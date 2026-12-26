import starterMetadata from "./starter-metadata.json" with { type: "json" };
import { STARTER_REACTIVE_GUIDE, STARTER_REACTIVE_TEST, STARTER_REACTIVE_AGENTS } from "./app-starter-reactive";
import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { STARTER_ENVIRONMENT, STARTER_ENVIRONMENT_TEST } from "./app-starter-environment";
import {
    appTemplateFiles,
    liteBridgeFiles,
    resolveStarterTemplate,
    type StarterTemplate,
    type StarterTemplateInput,
    type GovernanceProfileName,
} from "./app-starter-templates";
import { modelCommandTemplateFiles } from "./app-model-command-starter";
import { fullstackTemplateFiles } from "./app-fullstack-starter";
import { enterpriseVibecodingTemplateFiles } from "./app-enterprise-vibecoding-starter";
import { resolveFrontendFramework, type FrontendFramework } from "./app-frontend-templates";
import { STARTER_REVIEW_JOB, STARTER_REVIEW_JOB_TEST } from "./app-starter-review-job";
import { STARTER_ATTACHMENT_POSTGRES, STARTER_ATTACHMENT_SCHEMA } from "./app-starter-attachments";
import { STARTER_ATTACHMENT_WORKER, STARTER_ATTACHMENT_DELIVERY_WORKER } from "./app-starter-attachment-worker";
import { STARTER_EXECUTION_OBSERVABILITY, STARTER_WORKER_OBSERVABILITY } from "./app-starter-execution-observability";
import { STARTER_UPLOAD_FEATURE, STARTER_UPLOAD_SCHEMA, STARTER_UPLOAD_ADAPTER } from "./app-starter-upload";
import { STARTER_RUNTIME_ROLES_SCHEMA } from "./app-starter-roles";
import { STARTER_REVIEW_DELIVERY_HOST, STARTER_REVIEW_POSTGRES, STARTER_REVIEW_POSTGRES_TEST, STARTER_REVIEW_SCHEMA } from "./app-starter-postgres";
import { starterDatabaseFiles, STARTER_DATABASE_GUIDE } from "./app-starter-database";
import { STARTER_REVIEW_CLIENT, STARTER_REVIEW_TRANSPORT, STARTER_REVIEW_CLIENT_TEST } from "./app-starter-client";
import { STARTER_REVIEW_RECEIPTS } from "./app-starter-receipts";
import { STARTER_REVIEW_QUERY } from "./app-starter-query";
import { STARTER_TASK_CONTRACTS, STARTER_TASK_FEATURE, STARTER_TASK_HOST, STARTER_TASK_SCHEMA } from "./app-starter-tasks";

const { compiler: compilerMetadata, app: appMetadata, host: hostMetadata, commands: commandsMetadata, contracts: contractsMetadata, db: dbMetadata, dbZenstack: dbZenstackMetadata, modelTooling: modelToolingMetadata, sdk: sdkMetadata } = starterMetadata.packages;

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** Embedded source strings are included in both the npm CLI and standalone binary. */
export function appStarterFiles(name: string): Record<string, string> {
    return {
        ...liteBridgeFiles(name),
        ...starterDatabaseFiles(),
        "src/review/list-reviews.ts": STARTER_REVIEW_QUERY,
        "src/review/task-contracts.ts": STARTER_TASK_CONTRACTS,
        "src/review/tasks.ts": STARTER_TASK_FEATURE,
        "src/host/review-tasks.ts": STARTER_TASK_HOST,
        "migrations/005-review-task-recovery.sql": STARTER_TASK_SCHEMA,
        "package.json": json({
            name, version: "0.0.0", private: true, type: "module",
            engines: { bun: ">=1.5.0" },
            scripts: {
                compile: "bun --no-env-file node_modules/@supacloud/compiler/dist/cli.js compile",
                "check:generated": "bun --no-env-file node_modules/@supacloud/compiler/dist/cli.js check",
                typecheck: "tsc --noEmit",
                "db:generate": "supacloud-model generate && supacloud-db generate",
                "db:check": "supacloud-model check && supacloud-db check",
                "db:assess": "supacloud-db assess",
                "db:diff": "supacloud db plan --dir migrations",
                "db:plan": "supacloud db plan --dir migrations",
                "db:apply": "supacloud db apply --dir migrations",
                "db:pull": "supacloud-model pull",
                check: "bun run db:check && bun run compile && bun run check:generated && bun run typecheck && bun run test",
                test: "bun run compile && bun --no-env-file scripts/environment.ts test bun test",
                dev: "bun --no-env-file scripts/environment.ts development bun scripts/dev.ts",
                "dev:stack": "supacloud dev",
                "dev:integration": "bun --no-env-file scripts/environment.ts development bun scripts/integration.ts",
                build: "bun run db:check && bun run compile && bun run typecheck && bun build src/application.ts --target bun --minify --outdir output/supacloud",
                "env:development": "bun --no-env-file scripts/environment.ts development",
                "env:test": "bun --no-env-file scripts/environment.ts test",
                "env:staging": "bun --no-env-file scripts/environment.ts staging",
                "env:production": "bun --no-env-file scripts/environment.ts production",
            },
            dependencies: {
                "@supacloud/app": `^${appMetadata.version}`,
                "@supacloud/host": `^${hostMetadata.version}`,
                "@supacloud/commands": `^${commandsMetadata.version}`,
                "@supacloud/contracts": `^${contractsMetadata.version}`,
                "@supacloud/db": `^${dbMetadata.version}`,
                "@supacloud/db-zenstack": `^${dbZenstackMetadata.version}`,
                ...dbMetadata.dependencies,
                ...dbZenstackMetadata.dependencies,
                "@supacloud/js": `^${sdkMetadata.version}`,
                "@supabase/supabase-js": sdkMetadata.peerDependencies["@supabase/supabase-js"],
                effect: "4.2.1",
                typebox: "1.4.9",
                rxjs: appMetadata.dependencies.rxjs,
            },
            devDependencies: {
                "@supacloud/compiler": `^${compilerMetadata.version}`,
                "@supacloud/model-tooling": `^${modelToolingMetadata.version}`,
                "@types/bun": "^1.5.0",
                typescript: "7.1.2",
            },
        }),
        "tsconfig.json": json({
            compilerOptions: {
                target: "ES2022", module: "ESNext", moduleResolution: "bundler",
                strict: true, experimentalDecorators: true, skipLibCheck: true,
                noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true,
                noImplicitOverride: true, noPropertyAccessFromIndexSignature: true,
                noFallthroughCasesInSwitch: true, forceConsistentCasingInFileNames: true,
                useUnknownInCatchVariables: true,
                noEmit: true, types: ["bun"],
            },
            include: ["src/**/*.ts", "scripts/**/*.ts", "tests/**/*.ts", "generated/**/*.ts", "db/schema.ts", "db/modules.ts", "db/contracts/**/*.ts", "supacloud.config.ts", "zenstack/generated/**/*.ts"],
        }),
        "bunfig.toml": "env = false\n",
        ".gitignore": [
            "node_modules/", "dist/", "output/supacloud/", "output/database-audit/", ".supacloud/", ".supacloud-lite/", "db/migration-candidates/", ".env", ".env.*", "!.env.*.example", "!.env.test", "",
        ].join("\n"),
        ".env.development.example": "APP_ENV=development\nPORT=3000\n",
        ".env.test": "APP_ENV=test\n",
        ".env.staging.example": "APP_ENV=staging\n# Inject credentials using the deployment platform.\n",
        ".env.production.example": "APP_ENV=production\n# Inject credentials using the deployment platform.\n",
        "supacloud.config.ts": `import { defineSupacloudConfig } from "@supacloud/compiler";

export default defineSupacloudConfig({
  hostTarget: "bun-native",
  aotProfile: "balanced",
  databaseGovernance: { mode: "check", ownership: "assist" },
  delivery: {
    version: 1,
    build: {
      migrations: [
        { source: "migrations/001-review.sql", version: "1", name: "review", executor: "project-migration" },
        { source: "migrations/002-review-attachments.sql", version: "2", name: "review_attachments", executor: "project-migration" },
        { source: "migrations/003-review-uploads.sql", version: "3", name: "review_uploads", executor: "operator-provisioning" },
        { source: "migrations/004-review-runtime-roles.sql", version: "4", name: "review_runtime_roles", executor: "operator-provisioning" },
        { source: "migrations/005-review-task-recovery.sql", version: "5", name: "review_task_recovery", executor: "operator-provisioning" },
      ],
    },
  },
});
`,
        "REACTIVE.md": STARTER_REACTIVE_GUIDE,
        "AGENTS.md": STARTER_REACTIVE_AGENTS + STARTER_DATABASE_GUIDE,
        "tests/reactive.test.ts": STARTER_REACTIVE_TEST,
        "scripts/environment.ts": STARTER_ENVIRONMENT,
        "tests/environment.test.ts": STARTER_ENVIRONMENT_TEST,
        "scripts/dev.ts": `import { watchProject, compileOptionsFromConfig, loadSupacloudConfig } from "@supacloud/compiler";

if (process.env["APP_ENV"] !== "development") throw new Error("The demo server is development-only");
const profile = process.env["SUPACLOUD_DEV_PROFILE"] === "integration" ? "integration" : "fast";
if (profile === "integration") {
  const databaseUrl = process.env["SUPACLOUD_DEV_DATABASE_URL"];
  if (!databaseUrl) throw new Error("Integration requires an explicit loopback PostgreSQL database");
  const url = new URL(databaseUrl);
  if (!["postgres:", "postgresql:"].includes(url.protocol)
    || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || url.pathname.length <= 1 || url.search || url.hash
    || process.env["DATABASE_SOCKET_PATH"]
    || (process.env["DATABASE_URL"] && process.env["DATABASE_URL"] !== databaseUrl)) {
    throw new Error("Integration requires an explicit loopback PostgreSQL database without conflicting settings");
  }
  process.env["DATABASE_URL"] = databaseUrl;
}
const configured = compileOptionsFromConfig(await loadSupacloudConfig());
const governanceMode = profile === "integration" ? "enforce" as const : "check" as const;
const options = configured.databaseGovernance
  ? { ...configured, databaseGovernance: { ...configured.databaseGovernance, mode: governanceMode } }
  : configured;
let server: ReturnType<typeof Bun.spawn> | undefined;
let restarts = Promise.resolve();
let closing = false;
const watcher = watchProject({
  ...options,
  writeOnError: false,
  onEvent: (event) => {
    if (event.type === "compile-error") console.error(event.diagnostics);
    if (event.type !== "compiled") return;
    restarts = restarts.then(async () => {
      if (server) { server.kill(); await server.exited; }
      if (closing) return;
      const entry = process.env["SUPACLOUD_DEV_PROFILE"] === "integration" ? "scripts/serve-integration.ts" : "scripts/serve.ts";
      server = Bun.spawn([process.execPath, "--no-env-file", entry], {
        stdin: "inherit", stdout: "inherit", stderr: "inherit", env: process.env,
      });
    }).catch((error) => { console.error(error); process.exitCode = 1; });
  },
});
const close = async () => {
  closing = true;
  await watcher.close();
  await restarts;
  if (server) { server.kill(); await server.exited; }
  process.exit(0);
};
process.once("SIGINT", close);
process.once("SIGTERM", close);
await watcher.ready;
`,
        "scripts/integration.ts": `if (process.env["APP_ENV"] !== "development") throw new Error("Integration is development-only");
process.env["SUPACLOUD_DEV_PROFILE"] = "integration";
await import("./dev");
export {};
`,
        "scripts/serve-integration.ts": `import { createCompiledModules } from "../generated/application";
import { createDeliveryApplication } from "../src/delivery-host";

if (process.env["APP_ENV"] !== "development") throw new Error("Integration is development-only");
const databaseUrl = process.env["SUPACLOUD_DEV_DATABASE_URL"];
try {
  if (!databaseUrl) throw new Error();
  const url = new URL(databaseUrl);
  if (!["postgres:", "postgresql:"].includes(url.protocol)
    || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
    || url.pathname.length <= 1 || url.search || url.hash) throw new Error();
} catch {
  throw new Error("Integration requires an explicit loopback PostgreSQL database");
}
if (process.env["DATABASE_SOCKET_PATH"]
  || (process.env["DATABASE_URL"] && process.env["DATABASE_URL"] !== databaseUrl)) {
  throw new Error("Conflicting integration database settings");
}
process.env["DATABASE_URL"] = databaseUrl;
const port = Number(process.env["PORT"] ?? "3000");
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");
const abort = new AbortController();
const stopStartup = () => abort.abort();
process.once("SIGINT", stopStartup);
process.once("SIGTERM", stopStartup);
const application = await createDeliveryApplication(createCompiledModules(), { signal: abort.signal });
if (abort.signal.aborted) { await application.close(); throw new Error("Integration startup cancelled"); }
const server = Bun.serve({ hostname: "127.0.0.1", port, fetch: application.fetch });
const close = async () => {
  abort.abort();
  server.stop(true);
  await application.close();
};
process.once("SIGINT", close);
process.once("SIGTERM", close);
console.log("Local integration: " + server.url);
`,
        "scripts/serve.ts": `import { createDemo } from "./sandbox";

if (process.env["APP_ENV"] !== "development") throw new Error("The demo server is development-only");
const port = Number(process.env["PORT"] ?? "3000");
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");
const sandbox = createDemo();
const server = Bun.serve({
  hostname: "127.0.0.1", port,
  fetch: (request) => sandbox.app.handle(request),
});
console.log("Local demo: " + server.url);
`,
        "scripts/sandbox.ts": `import { createMemorySandbox } from "@supacloud/host";
import { createCompiledModules } from "../generated/application";

export function createDemo() {
  if (process.env["APP_ENV"] !== "development" && process.env["APP_ENV"] !== "test") {
    throw new Error("Memory adapters are restricted to development and test");
  }
  const sandbox = createMemorySandbox({
    modules: createCompiledModules(),
    identity: { authenticated: true, subject: "local-demo" },
    memoryGovernance: true,
  });
  sandbox.policy.grant("local-demo", "review.approve");
  sandbox.db.set("reviews", "demo", { state: "draft", version: 1 });
  return sandbox;
}
`,
        "src/application.ts": `import { createApplication } from "@supacloud/host";
import {
  createSupAuthRequestContext,
  type SupAuthContextOptions,
  type CommandGovernance,
  type ExecutionObserver,
} from "@supacloud/host";
import { createCompiledModules } from "../generated/application";

/** Trusted-host adapters. Keep these explicit so indexed ApplicationOptions access cannot widen to any. */
export interface AppAdapters {
  deps: Record<string, unknown>;
  requestContext: (
    request: Request,
    context: unknown,
    signal?: AbortSignal,
  ) => unknown | Promise<unknown>;
  commandGovernance: CommandGovernance;
  onExecution?: ExecutionObserver;
}

export interface CreatedApplication {
  fetch: (request: Request) => Promise<Response>;
  handle: (request: Request) => Promise<Response>;
  initialize: () => Promise<void>;
  destroy: () => Promise<void>;
}

function isRecord(value: unknown): value is { readonly [key: string]: unknown } {
  return typeof value === "object" && value !== null;
}

function isApplicationHost(value: unknown): value is {
  fetch: (request: Request) => Response | Promise<Response>;
  handle: (request: Request) => Response | Promise<Response>;
  initialize: () => void | Promise<void>;
  destroy: () => void | Promise<void>;
} {
  return isRecord(value)
    && typeof value["fetch"] === "function"
    && typeof value["handle"] === "function"
    && typeof value["initialize"] === "function"
    && typeof value["destroy"] === "function";
}

function isRequestContextFactory(value: unknown): value is AppAdapters["requestContext"] {
  return typeof value === "function";
}

export function readCreatedApplication(value: unknown): CreatedApplication {
  if (!isApplicationHost(value)) {
    throw new Error("createApplication returned an invalid application host");
  }
  return {
    fetch: async (request) => await value.fetch(request),
    handle: async (request) => await value.handle(request),
    initialize: async () => { await value.initialize(); },
    destroy: async () => { await value.destroy(); },
  };
}

// The host verifies external identity (SupAuth for unified login) before creating requestContext.
export function createApp(adapters: AppAdapters): CreatedApplication {
  const application: unknown = createApplication({
    deps: adapters.deps,
    requestContext: adapters.requestContext,
    commandGovernance: adapters.commandGovernance,
    name: ${JSON.stringify(name)},
    modules: createCompiledModules(),
    ...(adapters.onExecution === undefined ? {} : { onExecution: adapters.onExecution }),
  });
  return readCreatedApplication(application);
}

export function createSupAuthApp(
  identity: SupAuthContextOptions,
  adapters: Omit<AppAdapters, "requestContext">,
): CreatedApplication {
  const resolved: unknown = createSupAuthRequestContext(identity);
  if (!isRequestContextFactory(resolved)) {
    throw new Error("createSupAuthRequestContext must return a requestContext function");
  }
  return createApp({ ...adapters, requestContext: resolved });
}
`,
        "generated/application.ts": `// BOOTSTRAP ARTIFACT: bun run compile replaces this file.
// Keeping a typed placeholder lets the first compile resolve the application entrypoint.
export function createCompiledModules(): never {
  throw new Error("Run bun run compile before starting the application");
}
`,
        "src/review/review.ts": `import { Effect } from "effect";
import {
  Body, Command, Controller, DB_CLIENT, Get, Inject, Injectable, Param, Post,
  defineFeatureSlice, defineFeatureSpec, type Aspect,
} from "@supacloud/app";
import { ApplicationError, assertFeatureTransition, createSchemaDecoder } from "@supacloud/host";
import { ApproveBody, HealthResult, Params, ReviewResult, type ApprovalBody, type Review } from "./contracts";
import { REVIEW_VERSION_MAX } from "./limits";
import { VerifyReviewAttachment } from "./attachment";
import { ReviewUploads, ReviewUploadsController, type ReviewUploadPort } from "./uploads";
import { ReviewReceipts, ReviewReceiptsController, type ReviewReceiptPort } from "./receipts";
import { ReviewTasks, ReviewTasksController, type ReviewTaskPort } from "./tasks";

export const reviewSpec = defineFeatureSpec({
  name: "review",
  states: ["draft", "approved"],
  transitions: {
    approve: {
      from: "draft", to: "approved", command: "ApproveReview",
      permission: "review.approve", transaction: "required",
      idempotency: "required", audit: "review.approved",
      route: "POST /reviews/:id/approve",
    },
  },
});

// Production implementations must bind both operations to the current transaction.
export interface ReviewStore extends Partial<ReviewUploadPort>, Partial<ReviewReceiptPort>, Partial<ReviewTaskPort> {
  get(table: string, key: string): unknown;
  set(table: string, key: string, value: Review): void | Promise<void>;
}

// Explicit, statically compiled AOP. Do not log identity, request bodies or secrets.
export const requireRequest: Aspect = (context, next) => {
  if (!context.request) throw new ApplicationError("Request context required", { code: "REQUEST_REQUIRED" });
  return next();
};

const decodeReview = createSchemaDecoder(ReviewResult, { normalize: false });
function readReview(value: unknown): Review {
  try { return decodeReview(value); }
  catch {
    throw new ApplicationError("Review not found", { status: 404, code: "REVIEW_NOT_FOUND" });
  }
}

@Injectable({ scope: "request" })
export class ReviewApproval {
  constructor(@Inject(DB_CLIENT) private readonly store: ReviewStore) {}

  async execute(id: string, expectedVersion: number): Promise<Review> {
    const current = readReview(await this.store.get("reviews", id));
    if (current.version !== expectedVersion) {
      throw new ApplicationError("Review state or version changed", { status: 409, code: "REVIEW_CONFLICT" });
    }
    if (current.version === REVIEW_VERSION_MAX) {
      throw new ApplicationError("Review version is exhausted", { status: 409, code: "REVIEW_CONFLICT" });
    }
    const next = {
      state: assertFeatureTransition(reviewSpec, current.state, "approve"),
      version: current.version + 1,
    };
    await this.store.set("reviews", id, next);
    return next;
  }
}

@Injectable({ scope: "request" })
@Command({
  name: "review.approve", permission: "review.approve", transaction: "required",
  idempotency: "required", audit: "review.approved", aspects: [requireRequest],
})
export class ApproveReview extends ReviewApproval {
  constructor(@Inject(DB_CLIENT) store: ReviewStore) { super(store); }
}

type ReviewError =
    | { readonly _tag: "AUTHENTICATION_REQUIRED" }
    | { readonly _tag: "REVIEW_NOT_FOUND" }
    | { readonly _tag: "REVIEW_PERMISSION_DENIED" }
    | { readonly _tag: "REVIEW_CONFLICT" }
    | { readonly _tag: "FEATURE_TRANSITION_CONFLICT" }
    | { readonly _tag: "COMMAND_IDEMPOTENCY_CONFLICT" }
    | { readonly _tag: "COMMAND_REJECTED" }
    | { readonly _tag: "COMMAND_BINDING_MISMATCH" }
    | { readonly _tag: "COMMAND_OUTCOME_UNKNOWN" };

@Controller("/reviews")
export class ReviewController {
  constructor(@Inject(ReviewApproval) private readonly reviewApproval: ReviewApproval) {}

  @Get("/health", {
    responses: { 200: HealthResult },
    effect: { required: true, dependencies: [], errors: [], retry: "none" },
  })
  health(): Effect.Effect<{ ok: boolean }, never, never> { return Effect.succeed({ ok: true }); }

  @Post("/:id/approve", {
    command: ApproveReview,
    params: Params,
    body: ApproveBody,
    responses: { 200: ReviewResult },
    effect: {
      required: true,
      dependencies: [],
      errors: [
        { tag: "AUTHENTICATION_REQUIRED", status: 401, code: "AUTHENTICATION_REQUIRED" },
        { tag: "REVIEW_NOT_FOUND", status: 404, code: "REVIEW_NOT_FOUND" },
        { tag: "REVIEW_PERMISSION_DENIED", status: 403, code: "REVIEW_PERMISSION_DENIED" },
        { tag: "REVIEW_CONFLICT", status: 409, code: "REVIEW_CONFLICT" },
        { tag: "FEATURE_TRANSITION_CONFLICT", status: 409, code: "FEATURE_TRANSITION_CONFLICT" },
        { tag: "COMMAND_IDEMPOTENCY_CONFLICT", status: 409, code: "COMMAND_IDEMPOTENCY_CONFLICT" },
        { tag: "COMMAND_REJECTED", status: 403, code: "COMMAND_REJECTED" },
        { tag: "COMMAND_BINDING_MISMATCH", status: 501, code: "COMMAND_BINDING_MISMATCH" },
        { tag: "COMMAND_OUTCOME_UNKNOWN", status: 503, code: "COMMAND_OUTCOME_UNKNOWN" },
      ],
      retry: "none",
    },
  })
  approve(@Param("id") id: string, @Body() body: ApprovalBody): Effect.Effect<Review, ReviewError, never> {
    return Effect.promise(() => this.reviewApproval.execute(id, body.expectedVersion));
  }
}

export const ReviewFeature = defineFeatureSlice({
  name: "review", tags: ["type:feature"], spec: reviewSpec,
  providers: [ReviewApproval, ApproveReview, VerifyReviewAttachment, ReviewUploads, ReviewReceipts, ReviewTasks],
  controllers: [ReviewController, ReviewUploadsController, ReviewReceiptsController, ReviewTasksController],
  jobs: [VerifyReviewAttachment],
});
`,
        "src/review/attachment.ts": STARTER_REVIEW_JOB,
        "src/review/limits.ts": `// Matches the existing PostgreSQL integer version columns; widening requires a migration.
export const REVIEW_VERSION_MAX = 2147483647;
`,
        "src/review/contracts.ts": `import { t, type UnwrapSchema } from "@supacloud/host";
import { REVIEW_VERSION_MAX } from "./limits";
export const Params = t.Object({ id: t.String({ minLength: 1 }) });
export const ReviewVersion = t.Integer({ minimum: 1, maximum: REVIEW_VERSION_MAX });
export const ApproveBody = t.Object({ expectedVersion: ReviewVersion });
export const ApprovalInput = t.Object({ ...Params.properties, ...ApproveBody.properties }, { additionalProperties: false });
export type ApprovalBody = UnwrapSchema<typeof ApproveBody>;
export const ReviewResult = t.Object({
  state: t.Union([t.Literal("draft"), t.Literal("approved")]),
  version: ReviewVersion,
});
export type Review = UnwrapSchema<typeof ReviewResult>;
export const HealthResult = t.Object({ ok: t.Boolean() });
export const UploadParams = t.Object({ id: t.String({ format: "uuid" }) });
export const UploadBody = t.Object({
  artifactId: t.String({ format: "uuid" }), expectedVersion: ReviewVersion,
}, { additionalProperties: false });
export const UploadInput = t.Object({
  reviewId: UploadParams.properties.id, ...UploadBody.properties,
}, { additionalProperties: false });
export const UploadLocation = t.Object({
  artifactId: t.String({ format: "uuid" }), bucketId: t.String(), objectPath: t.String(),
});
export const UploadResult = t.Object({
  artifactId: t.String({ format: "uuid" }), runId: t.String({ format: "uuid" }),
  objectPath: t.String(), sha256: t.String({ pattern: "^[a-f0-9]{64}$" }), bytes: t.Integer({ minimum: 1, maximum: 1048576 }),
});
export const ReceiptParams = t.Object({
  id: t.String({ minLength: 1 }), operationId: t.String({ format: "uuid" }),
});
export const ReceiptQuery = t.Object({
  kind: t.Union([t.Literal("approve"), t.Literal("upload")]),
  expectedVersion: t.String({ pattern: "^[1-9][0-9]*$", maxLength: 16 }),
}, { additionalProperties: false });
export const ReceiptResult = t.Object({
  status: t.Union([t.Literal("confirmed"), t.Literal("unknown")]),
  operationId: t.String({ format: "uuid" }), reviewId: t.String({ minLength: 1 }),
});
export const ReceiptOperation = t.Object({
  kind: ReceiptQuery.properties.kind,
  reviewId: ReceiptParams.properties.id,
  operationId: ReceiptParams.properties.operationId,
  expectedVersion: ApprovalInput.properties.expectedVersion,
}, { additionalProperties: false });
export type ReviewOperation = UnwrapSchema<typeof ReceiptOperation>;
export type ReviewReceipt = UnwrapSchema<typeof ReceiptResult>;
export type ReviewUploadBody = UnwrapSchema<typeof UploadBody>;
export type ReviewUploadInput = UnwrapSchema<typeof UploadInput>;
export type ReviewUploadLocation = UnwrapSchema<typeof UploadLocation>;
export type ReviewUploadResult = UnwrapSchema<typeof UploadResult>;
`,
        "src/review/receipts.ts": STARTER_REVIEW_RECEIPTS,
        "src/review/uploads.ts": STARTER_UPLOAD_FEATURE,
        "src/client/reviews.ts": STARTER_REVIEW_CLIENT,
        "src/client/review-transport.ts": STARTER_REVIEW_TRANSPORT,
        "tests/review-client.test.ts": STARTER_REVIEW_CLIENT_TEST,
        "src/host/review-uploads.ts": STARTER_UPLOAD_ADAPTER,
        "src/host/review-postgres.ts": STARTER_REVIEW_POSTGRES,
        "src/host/review-attachments.ts": STARTER_ATTACHMENT_POSTGRES,
        "src/host/review-attachment-worker.ts": STARTER_ATTACHMENT_WORKER,
        "src/host/review-worker-observability.ts": STARTER_WORKER_OBSERVABILITY,
        "src/host/review-execution-observability.ts": STARTER_EXECUTION_OBSERVABILITY,
        "src/delivery-worker.ts": STARTER_ATTACHMENT_DELIVERY_WORKER,
        "src/delivery-host.ts": STARTER_REVIEW_DELIVERY_HOST,
        "migrations/001-review.sql": STARTER_REVIEW_SCHEMA,
        "migrations/002-review-attachments.sql": STARTER_ATTACHMENT_SCHEMA,
        "migrations/003-review-uploads.sql": STARTER_UPLOAD_SCHEMA,
        "migrations/004-review-runtime-roles.sql": STARTER_RUNTIME_ROLES_SCHEMA,
        "tests/postgres-host.test.ts": STARTER_REVIEW_POSTGRES_TEST,
        "tests/attachment.test.ts": STARTER_REVIEW_JOB_TEST,
        "tests/review.test.ts": `import { expect, test } from "bun:test";
import { createApp } from "../src/application";
import { createDemo } from "../scripts/sandbox";

function approve(sandbox: ReturnType<typeof createDemo>, key: string, expectedVersion = 1) {
  return sandbox.request("/reviews/demo/approve", {
    method: "POST", headers: { "content-type": "application/json", "idempotency-key": key },
    body: JSON.stringify({ expectedVersion }),
  });
}

test("health and successful transition with an idempotent replay", async () => {
  const sandbox = createDemo();
  expect((await sandbox.request("/reviews/health")).status).toBe(200);
  expect(await (await approve(sandbox, "once")).json()).toEqual({ state: "approved", version: 2 });
  expect(await (await approve(sandbox, "once")).json()).toEqual({ state: "approved", version: 2 });
  expect(sandbox.db.get("reviews", "demo")).toEqual({ state: "approved", version: 2 });
  expect(sandbox.audit).toEqual([{ command: "review.approve", outcome: "succeeded" }]);
});

test("permission denial, stale versions, invalid transitions and conflicting replays fail closed", async () => {
  const sandbox = createDemo();
  sandbox.policy.revoke("local-demo", "review.approve");
  expect((await approve(sandbox, "denied")).status).toBe(403);
  expect(sandbox.db.get("reviews", "demo")).toEqual({ state: "draft", version: 1 });
  sandbox.policy.grant("local-demo", "review.approve");
  expect((await approve(sandbox, "stale", 2)).status).toBe(409);
  expect(sandbox.db.get("reviews", "demo")).toEqual({ state: "draft", version: 1 });
  expect((await approve(sandbox, "success")).status).toBe(200);
  expect((await approve(sandbox, "invalid-transition", 2)).status).toBe(409);
  expect((await approve(sandbox, "success", 2)).status).toBe(409);
});

test("invalid input and a missing idempotency key never reach the handler", async () => {
  const sandbox = createDemo();
  expect((await approve(sandbox, "invalid", 0)).status).toBe(422);
  expect((await approve(sandbox, "")).status).toBe(400);
  expect(sandbox.db.get("reviews", "demo")).toEqual({ state: "draft", version: 1 });
});

test("transaction adapter rolls back mutations when work fails", async () => {
  const sandbox = createDemo();
  await expect(sandbox.db.transaction(() => {
    sandbox.db.set("reviews", "demo", { state: "approved", version: 2 });
    throw new Error("rollback");
  })).rejects.toThrow("rollback");
  expect(sandbox.db.get("reviews", "demo")).toEqual({ state: "draft", version: 1 });
});

test("the production composition root rejects missing governance adapters", () => {
  const sandbox = createDemo();
  expect(() => createApp({
    deps: { dbClient: sandbox.db },
    requestContext: () => ({ identity: { authenticated: true, subject: "test" } }),
    commandGovernance: { authorize: () => {} },
  })).toThrow('Command "review.approve" has no audit adapter');
  expect(sandbox.db.get("reviews", "demo")).toEqual({ state: "draft", version: 1 });
  expect(sandbox.audit).toEqual([]);
});
`,
        "README.md": `# ${name}

## Local Development

\`\`\`sh
bun install
bun run db:generate
bun run dev
\`\`\`

Bun 1.4+ is required. No SupaCloud account, token, PostgreSQL or S3 is needed
for this local demo. The server binds only to 127.0.0.1:3000. Set PORT in
.env.development.local to change it. Source changes trigger semantic compilation
and restart the server only after a successful compile. Demo data resets on restart.

\`\`\`sh
curl http://127.0.0.1:3000/reviews/health
curl -X POST http://127.0.0.1:3000/reviews/demo/approve \\
  -H 'Content-Type: application/json' -H 'Idempotency-Key: first-approval' \\
  -d '{"expectedVersion":1}'
\`\`\`

The included feature demonstrates a declared draft-to-approved transition,
compiler-checked command/route/governance bindings, an explicit AOP function,
HTTP schemas, permission denial, transaction rollback, idempotency and audit.
It is not a complete Maker-Checker workflow or a production authorization policy.

## Frontend SDK Boundary

src/client/reviews.ts supplies framework-neutral loading/empty/denied/error and
submission/conflict/unknown states. src/client/review-transport.ts binds ordinary
reads and private uploads to the existing user-scoped Supabase client, and
approval/registration to createAuthenticatedFetch. It never uses a service key.
Bind snapshot/subscribe to the view or SVAdmin store; dispose on identity change.
The example lists at most 100 rows. Loading and permission failures clear rows.
Unknown writes keep their operation ID and block resubmission. The default
lookup calls GET /reviews/:id/operations/:operationId with kind and
expectedVersion. It rechecks current authorization and reads the original
durable receipt; current row state alone cannot confirm the operation.
Construct createReviewPendingStore(localStorage, { projectId, tenantId,
applicationId, subject }) and pass it as createReviewClient's second argument.
The scope must come from the current authenticated session and application
binding. It stores no token or file bytes. Reload restores unknown, then
reconcile() performs only a receipt read; denied/conflicting lookup stays
unknown. Storage failures block writes. Dispose never deletes pending evidence.
Use one active mutation owner per identity/application: localStorage is not a
cross-tab atomic lock. Do not clear unresolved records to enable another write.

Use @supacloud/js as the platform SDK around your existing user-scoped
@supabase/supabase-js client. Pass that same client to existing UI providers;
supacloud.supabase exposes it unchanged. Keep UI routing, forms and query
caches in your frontend framework or svadmin, not in a new DI container.

For generated/client.ts, supply createAuthenticatedFetch from
@supacloud/js/contracts as its fetch option. Resolve the current user token
from the same Supabase session for each request; do not capture a token at
startup or introduce a second session store. Use a fixed trusted HTTPS API
origin. The authenticated transport rejects missing credentials and redirects
and does not replay a write after 401. Its underlying fetch must also be
single-attempt.

The local memory demo is not this authenticated production integration.
Never use supacloud.commands or supacloud.workflows from a browser action:
those RPCs require service-role credentials. Browser business commands use
application endpoints, optionally composed through @supacloud/js/contracts.
Management API tokens and service-role keys remain on trusted servers.

## Reads

Ordinary reads use Postrust through the existing user-scoped
@supabase/supabase-js client: client.from("starter_reviews").select("id,state,version").
Use the caller's session, RLS and grants; never introduce a second session store.
Command is the write boundary of this compiler application lane only.
Cross-table change, idempotency, and audit stay on the governed Command/RPC
boundary. Ordinary reads and low-risk CRUD stay on Postrust and
@supabase/supabase-js.

Use listReviews from src/review/list-reviews.ts for the paginated review list.
Type the existing client with ReviewReadDatabase (a read-only projection derived
from db/schema.ts), then call listReviews(client, { page: 1, pageSize: 25, signal }).
The helper returns data, total, page, pageSize and hasNextPage, orders by the unique
id and preserves PostgREST errors. Pages are one-based and limited to 100 rows.
Exact counts obey RLS but may be expensive on large tables; offset pages are not
a cross-request snapshot when records change. No owner filter replaces RLS.
Do not create a service-role client or a second auth session for this helper.
Existing starters can add this file without a new migration only if their reviewed
review-table grants and identity-mapping RLS from migration 003 are already applied.
The projection is not a full database export and grants no write access.

GraphQL is not generated or enabled by this starter. For a specific Query Contract,
explicitly configure graphql.schema with a role-scoped database export and add
checked query documents. ZModel and append-only migrations remain the database
authority; the export is a protocol snapshot, not a second schema source.

## Environments

Use .env.development.local for private developer values, .env.test for public
test fixtures, and platform-injected variables for staging/production.
.env.<target> is loaded first, then .env.<target>.local (development/staging only),
then process variables. Common .env, .env.local, dev.env, prod.env and parent
directories are never read. Test ignores .env.test.local; production rejects
.env.production.local. Values use Node parseEnv semantics, without dollar expansion.
Templates contain no credentials. Keep generated/ committed for drift checks.

\`\`\`sh
bun run env:staging bun run build
bun run env:production bun run build
\`\`\`

APP_ENV selects development/test/staging/production independently of optimization.
SUPACLOUD_ENV maps non-production targets to test and production to production.
Conflicting inherited environment selectors fail. Remote credentials must be
explicitly environment-tagged and complete; no target is inferred from a token.
The env wrappers do not deploy or verify credential ownership. Remote deployment
must also pin and validate the expected project and API origin.

## Production Boundary

\`bun run build\` creates output/supacloud/application.js, an application factory, not a
production server. The compiler is a devDependency and is absent from that
runtime entry. The memory demo is kept in scripts/ and refuses staging/production.

Import createApp from output/supacloud/application.js in your trusted host and supply:

- deps.dbClient implementing ReviewStore, with reads/writes bound to a real transaction;
- requestContext from verified identity, never a body-supplied actor;
- commandGovernance authorization, durable idempotency, transaction and audit adapters.

Keep backend bundles outside the frontend output directory. Vite normally cleans
dist/ before building; server artifacts placed there can be deleted or included
in a public frontend archive. Use disjoint output directories, not a disabled
frontend clean step. Compiler source artifacts remain in generated/.

The starter also includes src/host/review-postgres.ts and src/delivery-host.ts.
The PostgreSQL adapter executes the same compiled approval handler with durable
receipts, audit, current membership/ownership checks on replay and transaction-bound
storage. It is specific to review.approve and rejects unconfigured commands.
Its database is dedicated to one project/tenant, checked against
public.starter_application at startup and during authorization.

The migration owner must apply the platform command-persistence schema and
migrations/001-review.sql, provision the project/tenant binding and current
memberships. After migrations 002-003, an administrator can apply
migrations/004-review-runtime-roles.sql to create the NOLOGIN, non-superuser,
non-BYPASSRLS roles starter_review_http and starter_review_worker. These names
are cluster-wide and reserved for this reference application; existing names
cause failure instead of silently adopting unknown privileges. Use a separate
application cluster or explicitly reviewed role naming for additional instances.
Provision separate unprivileged LOGIN accounts outside source control and grant
each exactly its matching runtime role, never the migration owner or service_role.
Keep public schema CREATE revoked from PUBLIC on the target database; verify
inherited grants and default privileges before activating the accounts.
The HTTP role can approve, bind attachments, append receipts/audits and start
Workflows. The Worker database role can read authorization records and insert
immutable results, but cannot approve, bind or start Workflows through SQL.
Row-lock column privileges have restrictive RLS checks preventing authority
record updates. Backend object authorization remains in the trusted adapters;
these roles do not establish per-request RLS identity. The Storage/Workflow
service key remains separately privileged and requires platform acceptance.
The local native-Lite detached hosts use separate restricted LOGIN accounts;
fixture setup and other test profiles still use the owned migration role.
This is not production-role acceptance. Ordinary API clients cannot edit membership
or the database binding. No migration, binding, member or review is auto-created
by the HTTP host. This SQL file is not a migration runner or a recovery receipt.

The starter's delivery.build.migrations explicitly declares these five files.
Immutable targets archive their exact bytes and a migrations.json inventory;
project migrations and operator provisioning use separate directories.
001-002 declare project migration handling. 003 changes Storage policies and
004 creates cluster-wide roles and 005 adds the task recovery ledger and scoped
backend grants, so these declare operator provisioning; ordinary
project-role permission to perform those changes has not been established.
These raw SQL hashes are not the platform ledger's normalized-statement
checksums. Building or copying an archive never applies SQL, proves compatibility
or authorizes execution. Reconcile with the selected environment's canonical
ledger and use the existing platform migration flow for project migrations;
operator provisioning requires its separate administrator path.
Keep the platform Commands/Workflow prerequisites and their versions under
platform management. They are not silently copied into application migrations.

For an immutable executable HTTP build, configure delivery.build.httpApplications
with target "api" and source "delivery-host.ts". The declared attachment Job also
requires an explicitly selected runtime with process isolation and a durable
queue; configure delivery.runtime only after that target is selected. Then run
\`bun --no-env-file node_modules/@supacloud/compiler/dist/cli.js build\`.
Inject DATABASE_URL, APP_TENANT_ID, SUPACLOUD_PROJECT_ID, SUPAUTH_ISSUER,
SUPAUTH_AUDIENCE, SUPAUTH_CLIENT_ID and SUPAUTH_JWKS_URL at runtime.
The generated host calls \`createBunSqlHost\`, so application modules receive the
platform-owned Bun SQL pool and never read or parse DATABASE_URL.
Identity uses the configured remote JWKS verifier, never a synthetic local key.
PORT/HOST and shutdown are owned by the delivery runtime; the host closes its pool.
Do not include runtime secrets in the source tree or build inputs.

The Job output remains a factory unless a worker host is explicitly selected.
Without REVIEW_ATTACHMENTS=enabled this HTTP host delivers approval only and
authenticated upload requests return 501. With that setting, SUPACLOUD_URL and
SUPACLOUD_SERVICE_ROLE_KEY are required; shipped adapters register/bind uploads
and enqueue attachment verification through afterApproved in the approval
transaction. A separately delivered worker consumes it.
With attachments enabled, GET /reviews/:id/attachment-task returns the current
authorized task state. POST /reviews/:id/attachment-task/retry takes expectedVersion,
expectedRunId and a new recoveryId UUID. Reuse that same body/recoveryId after an
uncertain response; do not generate another key until the outcome is reconciled.
Only failed runs can be retried. A retry creates a linked new run, receipt and audit
in one transaction, preserving the old run and its attempts. Concurrent distinct
recovery requests cannot both replace the same failed run. Read status after the
receipt: its queued state describes submission, not necessarily the current state.
Apply migration 005 before updating either HTTP or Worker code; it extends only
backend capabilities. Do not grant Workflow access to browser roles.
An HTTP listener or immutable build does not prove full-platform identity,
migration compatibility, activation, application rollback or data recovery.

The demo store uses synchronous get/set. ApproveReview awaits both operations,
so an async database repository can implement ReviewStore without replacing the
business handler. Bind that repository to the command's current transaction;
awaiting a write alone does not establish durability or atomicity.
The authoritative database must lock or compare row versions, enforce authorization,
and commit transition, idempotency receipt and audit atomically. For distributed
side effects use a transactional outbox. Client state machines are projections,
not a security boundary. Missing declared runtime adapters reject application
startup before any request is served.

## Unified User Center

For enterprise unified login, use SupAuth as the external user center. This
starter exports createSupAuthApp(identity, adapters) from output/supacloud/application.js.
Supply issuer, audience, clientId, projectId, an explicit HTTPS jwksUrl and resolveAccess
that reads current application-local access. The runtime verifies credential
signatures, configured issuer and audience, allowed asymmetric algorithms/keys
and expiry before constructing requestContext. The token must have the
authenticated user role and matching client_id/azp application binding.
Invalid credentials return 401; verification service failures return 503.
It does not create a user center.

Map the verified issuer and subject to application-local membership and
permissions. A unified user does not automatically have access to every project.
Never trust a body-supplied actor or an unverified decoded token. When identity
cannot be verified, deny protected access; never fall back to the demo identity,
local login or a service-role bypass. Do not duplicate passwords or token issuance
in business modules. Recheck business authorization on idempotent replay.

Local compilation and deterministic tests do not require SupAuth credentials.
Before production acceptance, test legitimate SupAuth sessions across two
applications, cross-project denial, invalid/expired credentials and permission
revocation. The local memory tests are not proof of these integration guarantees.

## Approval Attachments

src/review/attachment.ts declares review.verify-attachment. Its input contains
only review ID, approved revision and immutable artifact ID, never a signed URL
or a user token. The compiled Job checks the uploaded bytes against the registered
digest and awaits a durable result. It does not create a queue, upload objects,
grant access or implement its own retry engine.

The trusted host must upload through private Storage, validate current ownership,
register an immutable Artifact and bind it to the review. Commit approval and
Workflow submission in the same database transaction. A separate worker claims
the existing Workflow and invokes the compiled Job with a ReviewAttachmentStore.
Its reader authorizes the worker independently; its writer rechecks the review
revision/artifact binding and persists the result idempotently before acknowledgement.
After a lost acknowledgement, reconcile that result instead of repeating effects.
The generated Job first calls store.readResult. The PostgreSQL adapter rechecks
current permission, ownership, revision and project/tenant binding inside the
read transaction, then validates a stored result with AttachmentResult. A valid
committed result skips Storage download and result insertion on redelivery.
Revoked access or a malformed/conflicting result fails closed, not as a cache miss.
Existing custom ReviewAttachmentStore implementations must add readResult with
these same authorization and validation guarantees when adopting this Job.
This does not automatically restart a halted worker, reset the attempt budget,
or make external side effects atomic with the database.

src/host/review-attachments.ts supplies createReviewAttachmentAdapters with a
durable store and enqueue callback for the approval adapter's afterApproved hook.
Apply migrations/002-review-attachments.sql with the migration owner; no process
automatically provisions attachment tables or grants backend permissions.
Provision the Artifact/Storage service client and database for the same project.
The adapter checks the database project/tenant, current approval permission,
ownership and revision, exact registered object path, type and size. It rejects
conflicting durable results instead of treating any previous result as success.
The service endpoint's project binding remains the host operator's responsibility.
Apply migrations/003-review-uploads.sql and explicitly provision each member's
storage_subject using the platform's verified external-identity mapping.
The migration creates a private 1 MiB text/plain bucket, member/review read
policies and Storage INSERT/SELECT policies. Restrictive ownership and
UPDATE/DELETE fences prevent ordinary authenticated users from changing bytes
before Artifact registration even if broader permissive Storage policies exist.
These fences are bucket-scoped and do not grant access to other buckets.
Service-role provisioning, identity mapping and backend privileges still require
platform-specific review; the server service key must never reach callers.

POST /reviews/:id/attachment-upload accepts artifactId (a client-generated UUID)
and expectedVersion, and returns the identity-derived private bucket/path.
Upload there using the caller's authenticated Storage client, never a service
key or upsert. POST /reviews/:id/attachment-registration with the same body
computes the digest on the server, registers the immutable Artifact, then binds
it through a durable review.attach transaction with audit. These routes belong
to the compiled ApplicationGraph; they are not hidden host fetch handlers.
Registration is explicitly two-phase, not a distributed transaction: a failed
binding can leave an immutable orphan. Retry the same artifactId/body; do not
delete immutable evidence after an uncertain result. Current ownership,
membership, permission, project/tenant and revision are rechecked before binding
and on replay. The same binding can replay after its corresponding approval;
new uploads cannot be prepared once the review is approved.

src/delivery-worker.ts supplies a separate executable worker host. Bind it with
delivery.build.workerApplications: [{ target: "jobs", source: "delivery-worker.ts" }].
It uses the existing Workflow SDK and the compiled attachment Job, not a second
retry engine. Inject SUPACLOUD_URL, SUPACLOUD_SERVICE_ROLE_KEY,
SUPACLOUD_PROJECT_ID, APP_TENANT_ID, REVIEW_WORKER_ID and DATABASE_URL.
The generated worker also uses \`createBunSqlHost\`; connection parsing remains
inside the trusted host package.
Alternatively use DATABASE_SOCKET_PATH with DATABASE_NAME and DATABASE_USER,
but never alongside DATABASE_URL. Secrets belong only in runtime configuration.
REVIEW_QUEUE_OWNERSHIP must be exclusive-review-attachments: the Workflow claim
API is shared and unfiltered, so this worker cannot safely share it with other
workflow types. Unknown workflows, versions, steps, unbound run IDs and uncertain
claim/settlement receipts latch a fatal failure and stop new claims. Unknown
claims remain unsettled for operator recovery, not automatically failed.
Ordinary Job failures use canonical Workflow retry/fail; completion follows the
committed idempotent result. The host's failure promise makes the executable exit
nonzero with bounded cleanup. Restart only after investigating an ownership or
receipt failure; repeated automatic restart can exhaust an unknown run's attempts.

The delivery worker emits review-worker-execution JSON lines to stdout using
src/host/review-worker-observability.ts, which re-exports the shared observer
from src/host/review-execution-observability.ts. Events contain timestamp, workerId,
kind, operation, stage, phase and optional requestId/durationMs. For attachment
jobs, requestId is the Workflow run ID; join it to starter_attachments.run_id
or the current starter_attachment_retries lineage, not to an HTTP request ID.
Only selected execution metadata is serialized, never input, output, errors,
credentials or database parameters. Correlation identifiers must be opaque,
non-secret identifiers; malformed identifiers and invalid durations are omitted.
Logging is best effort and cannot alter a job outcome. A succeeded stage is not
proof of queue settlement: confirm the Workflow receipt and durable attachment
result separately. Configure stdout collection in the deployment environment;
the starter does not install a collector or prove gateway trace propagation.

The HTTP delivery host uses the same serializer for review-http-execution events
with component review-http. Route and command events preserve their requestId
from the existing request context and do not contain a workerId. Do not equate
that request ID with a Workflow run ID or an idempotency key. Identity resolution
and failures before an execution observer is reached are not covered by these
events; use the platform's existing request/identity logs for those failures.
Both hosts emit only execution metadata, not access logs or audit receipts.

The memory demo does not start this worker. The included unit tests exercise the
handler contract, not production Storage, queue delivery or external identity.

## Inspection And Repair

\`\`\`sh
supacloud app context --root . --target review --events execution.ndjson --request-id request-123 --format json
bunx supacloud-compiler context review --root src --json
bunx supacloud-compiler context review --root src --events execution-events.json --request-id request-123 --json
bunx supacloud-compiler explain review --root src
bunx supacloud-compiler check --json
bunx supacloud-compiler fix ./fix.json --dry-run
\`\`\`

Context packs include directional dependencies, relevant aspect files, diagnostics
and static execution plans, without provider values or source expressions.
The app context entry point retains its module workflow and adds a separate
execution evidence block when --events and --request-id are provided together.
It requires an explicit --target and --format json, rejects --write, and
resolves relative event paths from --root. The app context action supports
the same flags. Omit both execution flags for the unchanged authoring context.
The optional --events example expects a trusted host
to capture approved onExecution metadata in { "version": 1, "events": [...] }.
It also accepts a bounded JSON-lines export containing only the generated
review-http-execution and review-worker-execution records. Pass that file
directly as --events execution.ndjson; use the HTTP request ID or Workflow run
ID appropriate to the selected operation. Unknown log records, extra fields,
malformed lines and oversized files fail the entire read rather than being
silently skipped. Wrapper timestamps, component names and worker IDs are
validated then excluded from the context metadata. Review the export before
sharing; context correlation still does not authenticate the log source.
It selects one opaque request ID, omits payloads and source expressions, and applies
input/output size limits. It does not read arbitrary logs, prove deployment versions,
identify a root cause or apply repairs. Never put credentials or business data in
request IDs. Fixes default to preview; use --write only after reviewing the selected
policy. Invalid transaction/idempotency modes fail compilation instead of
silently disabling governance. onExecution receives metadata-only trace events;
durable audit still belongs to the command governance adapter.

${STARTER_DATABASE_GUIDE}

## CI

After the first compilation, commit generated/. In CI run
\`bun run check:generated\` before any command that regenerates files, then
\`bun run typecheck\` and \`bun run test\`. \`bun run check\` bootstraps a newly
initialized project. The compiler's strict mode checks metadata, type safety
and governance; TypeScript checks both application and generated source.
`,
    };
}

export async function initializeAppProject(options: {
    root?: string;
    name?: string;
    template?: StarterTemplateInput;
    frontend?: FrontendFramework | string;
    governance?: GovernanceProfileName;
}): Promise<{
    root: string; name: string; files: string[]; template: StarterTemplate; frontend: FrontendFramework;
}> {
    const root = resolve(options.root ?? process.cwd());
    const name = options.name ?? basename(root);
    if (!/^[a-z][a-z0-9-]*$/.test(name) || name.length > 100) {
        throw new Error("Project name must be lowercase kebab-case (1-100 characters)");
    }
    await mkdir(root, { recursive: true });
    const stat = await lstat(root);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("Project root must be a real directory");
    if ((await readdir(root)).some((entry) => entry !== ".git")) {
        throw new Error("app init requires an empty directory (an existing .git directory is allowed)");
    }
    const template = resolveStarterTemplate(options.template);
    const defaultFrontend: FrontendFramework =
        template === "minimal" || template === "fullstack" ? "react" : "none";
    const frontend = resolveFrontendFramework(options.frontend, defaultFrontend);
    if (template === "fullstack" && frontend === "none") {
        throw new Error("--template fullstack requires --frontend react, vue, or svelte");
    }
    const sdk = {
        "@supacloud/js": `^${sdkMetadata.version}`,
        "@supabase/supabase-js": sdkMetadata.peerDependencies["@supabase/supabase-js"],
    };
    const files = (() => {
        switch (template) {
            case "command":
                return appStarterFiles(name);
            case "model-command":
                return modelCommandTemplateFiles(name, sdk);
            case "fullstack":
                return fullstackTemplateFiles(name, sdk, frontend as "react" | "vue" | "svelte");
            case "enterprise-vibecoding":
                return enterpriseVibecodingTemplateFiles(name, sdk);
            case "minimal":
            case "client":
                return appTemplateFiles(name, template, sdk, frontend, options.governance ?? "standard");
            default: {
                const exhausted: never = template;
                throw new Error(`Unknown app init template: ${String(exhausted)}`);
            }
        }
    })();
    for (const [relativePath, content] of Object.entries(files)) {
        const path = join(root, relativePath);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, content, { encoding: "utf8", flag: "wx" });
    }
    return { root, name, files: Object.keys(files), template, frontend };
}
