/**
 * Governance profiles mirrored from `@supacloud/compiler` (`types.ts`).
 * Kept local because cross-package typecheck lanes resolve the compiler only
 * through its built dist types, which are not guaranteed to exist there.
 */
export type GovernanceProfileName = "starter" | "standard" | "enterprise";
import starterMetadata from "./starter-metadata.json" with { type: "json" };
import { STARTER_ENVIRONMENT, STARTER_ENVIRONMENT_TEST } from "./app-starter-environment";
import { webDirectoryFiles, type FrontendFramework } from "./app-frontend-templates";

const {
  compiler: compilerMetadata,
  app: appMetadata,
  host: hostMetadata,
  commands: commandsMetadata,
  contracts: contractsMetadata,
} = starterMetadata.packages;

/** Canonical init templates. Unknown values fail closed. */
export const STARTER_TEMPLATES = ["minimal", "client", "command", "model-command", "fullstack", "enterprise-vibecoding"] as const;
export type StarterTemplate = (typeof STARTER_TEMPLATES)[number];

/** Forced vibecoding default: compiler, @supacloud/host, and @supacloud/app. */
export const DEFAULT_STARTER_TEMPLATE = "minimal" satisfies StarterTemplate;

/** Explicit data-plane-only scaffold. Never the default. */
export const CLIENT_STARTER_TEMPLATE = "client" satisfies StarterTemplate;

/**
 * Accepted CLI aliases. `app` was the 2518 name for the compiler stack and
 * resolves to `minimal` so packed smoke scripts keep working.
 */
export const STARTER_TEMPLATE_ALIASES = {
  app: "minimal",
} as const satisfies Readonly<Record<string, StarterTemplate>>;

export type StarterTemplateInput = StarterTemplate | keyof typeof STARTER_TEMPLATE_ALIASES;

export interface StarterSdkDependencies {
  "@supacloud/js": string;
  "@supabase/supabase-js": string;
}

export function isStarterTemplate(value: string): value is StarterTemplate {
  return (STARTER_TEMPLATES as readonly string[]).includes(value);
}

/** Resolve CLI/API input to a canonical template. Undefined selects the forced default. */
export function resolveStarterTemplate(input: string | undefined): StarterTemplate {
  if (input === undefined) return DEFAULT_STARTER_TEMPLATE;
  if (isStarterTemplate(input)) return input;
  if (Object.hasOwn(STARTER_TEMPLATE_ALIASES, input)) {
    return STARTER_TEMPLATE_ALIASES[input as keyof typeof STARTER_TEMPLATE_ALIASES];
  }
  throw new Error(
    `Unknown app init template: ${input}. Use ${STARTER_TEMPLATES.join(", ")}`
    + " (`app` is accepted as an alias of `minimal`).",
  );
}

function assertNeverTemplate(value: never): never {
  throw new Error(`Unhandled starter template: ${String(value)}`);
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

/** Bridge generated app projects with SupaCloud Lite + AppHost single-command local stack. */
export function liteBridgeFiles(name: string, includeWeb = false): Record<string, string> {
  return {
    "supabase/config.toml": [
      `project_id = ${JSON.stringify(name)}`,
      "",
      "[api]",
      'schemas = ["public"]',
      "",
      "[auth]",
      "enabled = true",
      "",
      "[db.seed]",
      "enabled = true",
      "",
    ].join("\n"),
    "supabase/migrations/.gitkeep": "",
    "supabase/db/modules.ts": `export default {
  name: "app",
  owns: { tables: [] as string[] },
};
`,
    "supacloud.apphost.json": json({
      services: [
        {
          name: "api",
          command: "bun",
          args: ["run", "dev"],
          url: "http://127.0.0.1:3000",
        },
        ...(includeWeb
          ? [{
              name: "web",
              command: "bun",
              args: ["run", "dev:web"],
              url: "http://127.0.0.1:5173",
              exposeBridge: false,
            }]
          : []),
      ],
    }),
  };
}

const DEV_SCRIPT = `import { watchProject, compileOptionsFromConfig, loadSupacloudConfig } from "@supacloud/compiler";

if (process.env["APP_ENV"] !== "development") throw new Error("The demo server is development-only");
let server: ReturnType<typeof Bun.spawn> | undefined;
let restarts = Promise.resolve();
let closing = false;
const watcher = watchProject({
  ...compileOptionsFromConfig(await loadSupacloudConfig()),
  writeOnError: false,
  onEvent: (event) => {
    if (event.type === "compile-error") console.error(event.diagnostics);
    if (event.type !== "compiled") return;
    restarts = restarts.then(async () => {
      if (server) { server.kill(); await server.exited; }
      if (closing) return;
      server = Bun.spawn([process.execPath, "--no-env-file", "scripts/serve.ts"], {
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
`;

const SERVE_SCRIPT = `import { createDevApp } from "./sandbox";

if (process.env["APP_ENV"] !== "development") throw new Error("The demo server is development-only");
const port = Number(process.env["PORT"] ?? "3000");
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");
const app = createDevApp();
const server = Bun.serve({
  hostname: "127.0.0.1", port,
  fetch: (request) => app.handle(request),
});
console.log("Local demo: " + server.url);
`;

const APPLICATION_SOURCE = (name: string): string => `import {
  createApplication,
  createSupAuthRequestContext,
  isApplicationHost,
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

function isRequestContextFactory(value: unknown): value is AppAdapters["requestContext"] {
  return typeof value === "function";
}

export function readCreatedApplication(value: unknown): CreatedApplication {
  if (!isApplicationHost(value)) {
    throw new Error("createApplication returned an invalid application host");
  }
  return {
    fetch: async (request) => await value.handle(request),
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
`;

const GENERATED_BOOTSTRAP = `// BOOTSTRAP ARTIFACT: bun run compile replaces this file.
// Keeping a typed placeholder lets the first compile resolve the application entrypoint.
export function createCompiledModules(): never {
  throw new Error("Run bun run compile before starting the application");
}
`;

const GENERATED_SLICES_BOOTSTRAP = `// BOOTSTRAP ARTIFACT: bun run compile replaces this file.
export const GENERATED_SLICE_MODELS = [] as const;
export function createGeneratedSliceDeps(_bind?: unknown): Record<string, unknown> {
  return {};
}
`;

const GENERATED_CLIENT_BOOTSTRAP = `// BOOTSTRAP ARTIFACT: bun run compile replaces this file.
export function createApiClient(_options?: {
  baseUrl?: string;
  fetch?: typeof globalThis.fetch;
}) {
  return {
    health: {
      health: {
        query: async (_input: Record<string, unknown>) => ({ ok: true }),
      },
    },
    procedureClient: {},
  };
}
`;

export function baseTemplateFiles(
  name: string,
  sdkDependencies: StarterSdkDependencies,
  frontend: FrontendFramework = "react",
  governance: GovernanceProfileName = "standard",
): Record<string, string> {
  const includeWeb = frontend !== "none";
  return {
    ...liteBridgeFiles(name, includeWeb),
    "package.json": json({
      name, version: "0.0.0", private: true, type: "module",
      ...(includeWeb ? { workspaces: ["web"] } : {}),
      engines: { bun: ">=1.5.0" },
      scripts: {
        compile: "bun --no-env-file node_modules/@supacloud/compiler/dist/cli.js compile",
        "check:generated": "bun --no-env-file node_modules/@supacloud/compiler/dist/cli.js check",
        typecheck: "bun check --no-script",
        inspect: "bun --no-env-file node_modules/@supacloud/compiler/dist/cli.js graph --json",
        check: "bun run compile && bun run check:generated && bun run typecheck && bun run test",
        test: "bun run compile && bun --no-env-file scripts/environment.ts test bun test",
        dev: "bun --no-env-file scripts/environment.ts development bun scripts/dev.ts",
        ...(includeWeb
          ? {
              "dev:web": "bun run --cwd web dev",
              "build:web": "bun run --cwd web build",
              "typecheck:web": "bun run --cwd web typecheck",
            }
          : {}),
        "dev:stack": "supacloud dev",
        build: "bun run compile && bun run typecheck && bun build src/application.ts --target bun --minify --outdir output/supacloud",
        "env:development": "bun --no-env-file scripts/environment.ts development",
        "env:test": "bun --no-env-file scripts/environment.ts test",
        "env:staging": "bun --no-env-file scripts/environment.ts staging",
        "env:production": "bun --no-env-file scripts/environment.ts production",
        "hooks:install": "git config core.hooksPath .githooks",
      },
      dependencies: {
        "@supacloud/app": `^${appMetadata.version}`,
        "@supacloud/commands": `^${commandsMetadata.version}`,
        "@supacloud/contracts": `^${contractsMetadata.version}`,
        "@supacloud/host": `^${hostMetadata.version}`,
        effect: "4.2.1",
        typebox: "1.4.9",
        ...sdkDependencies,
      },
      devDependencies: {
        "@supacloud/compiler": `^${compilerMetadata.version}`,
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
      include: ["src/**/*.ts", "scripts/**/*.ts", "tests/**/*.ts", "generated/**/*.ts", "supacloud.config.ts"],
    }),
    "bunfig.toml": "env = false\n",
    ".mcp.json": json({
      mcpServers: {
        "supacloud-local": {
          command: "supacloud",
          args: ["mcp", "serve", "--project-dir", "."],
        },
      },
    }),
    ".gitignore": ["node_modules/", "web/node_modules/", "web/dist/", "dist/", "output/supacloud/", ".supacloud/", ".supacloud-lite/", ".env", ".env.*", "!.env.*.example", "!.env.test", ""].join("\n"),
    ".env.development.example": "APP_ENV=development\nPORT=3000\n",
    ".env.test": "APP_ENV=test\n",
    ".env.staging.example": "APP_ENV=staging\n# Inject credentials using the deployment platform.\n",
    ".env.production.example": "APP_ENV=production\n# Inject credentials using the deployment platform.\n",
    "supacloud.config.ts": `import { defineSupacloudConfig } from "@supacloud/compiler";

export default defineSupacloudConfig({
  governance: ${JSON.stringify(governance)},
  aotProfile: "balanced",
  zmodel: "zenstack/schema.zmodel",
  generateFeatureManifest: true,
  generateCommandContracts: true,
  generateUiCatalog: true,
  generateRlsMatrixTests: true,
  generateFactories: true,
  generateAiDigest: true,
  generateFsm: true,
  generateHybridSearch: true,
  generateDevPersonas: true,
  generateContractSnapshot: true,
  envSchema: {
    APP_ENV: { required: true, enum: ["development", "test", "staging", "production"] },
    PORT: { required: false, pattern: "^[0-9]+$" },
    SUPABASE_URL: { required: false },
    SUPABASE_ANON_KEY: { required: false },
  },
});
`,
    "src/application.ts": APPLICATION_SOURCE(name),
    "generated/application.ts": GENERATED_BOOTSTRAP,
    "generated/slices.ts": GENERATED_SLICES_BOOTSTRAP,
    "generated/client.ts": GENERATED_CLIENT_BOOTSTRAP,
    "scripts/environment.ts": STARTER_ENVIRONMENT,
    "tests/environment.test.ts": STARTER_ENVIRONMENT_TEST,
    "scripts/dev.ts": DEV_SCRIPT,
    "scripts/serve.ts": SERVE_SCRIPT,
    ".githooks/pre-commit": `#!/usr/bin/env sh
set -eu
if command -v supacloud >/dev/null 2>&1; then
  exec supacloud app verify --changed
fi
exec bun run check
`,
    ".github/workflows/supacloud-governance.yml": `name: SupaCloud Governance Gate

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  governance:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout with full git history (for Governance Ratchet SC4230-SC4233)
        uses: actions/checkout@v4
        with:
          fetch-depth: 0

      - name: Setup Bun
        uses: oven-sh/setup-bun@v2

      - name: Install dependencies
        run: bun install --frozen-lockfile

      - name: Run SupaCloud changed-scope verification & PR scorecard
        shell: bash
        run: |
          set -euo pipefail
          STATUS=0
          if command -v supacloud >/dev/null 2>&1; then
            supacloud app verify --changed --markdown > governance-scorecard.md || STATUS=$?
            cat governance-scorecard.md >> "$GITHUB_STEP_SUMMARY"
          else
            bun run check || STATUS=$?
            echo "Installed CLI not found; ran workspace 'bun run check' (status=$STATUS)." >> "$GITHUB_STEP_SUMMARY"
          fi
          exit $STATUS
`,
  };
}

const DATA_CLIENT = `import { createClient, type SupabaseClient } from "@supabase/supabase-js";

/** Official data-plane client. Provisioned projects are reached with this client. */
export function createDataClient(input: { url: string; anonKey: string }): SupabaseClient {
  const url = new URL(input.url);
  const loopback = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new Error("Use the project HTTPS API URL, or loopback HTTP for local development");
  }
  if (input.anonKey.trim().length < 8 || input.anonKey !== input.anonKey.trim()) {
    throw new Error("Use the anon or publishable key");
  }
  return createClient(url.toString(), input.anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}
`;

const DATA_CLIENT_TEST = `import { expect, test } from "bun:test";
import { createDataClient } from "../src/client";

test("the data client is the official supabase-js client", () => {
  const client = createDataClient({ url: "http://127.0.0.1:54321", anonKey: "public-anon-key" });
  expect(typeof client.from).toBe("function");
  expect(typeof client.channel).toBe("function");
});

test("non-local http URLs are rejected", () => {
  expect(() => createDataClient({ url: "http://example.com", anonKey: "public-anon-key" })).toThrow("HTTPS");
});
`;

/** Explicit `--template client`: official supabase-js only. Not the default. */
function supabaseClientTemplate(name: string, sdkDependencies: StarterSdkDependencies): Record<string, string> {
  return {
    "package.json": json({
      name, version: "0.0.0", private: true, type: "module",
      engines: { bun: ">=1.5.0" },
      scripts: {
        typecheck: "tsc --noEmit",
        test: "bun test",
        check: "bun run typecheck && bun run test",
      },
      dependencies: {
        "@supabase/supabase-js": sdkDependencies["@supabase/supabase-js"],
      },
      devDependencies: {
        "@types/bun": "^1.5.0",
        typescript: "7.1.2",
      },
    }),
    "tsconfig.json": json({
      compilerOptions: {
        target: "ES2022", module: "ESNext", moduleResolution: "bundler",
        strict: true, skipLibCheck: true,
        noUncheckedIndexedAccess: true, exactOptionalPropertyTypes: true,
        noImplicitOverride: true, noPropertyAccessFromIndexSignature: true,
        noFallthroughCasesInSwitch: true, forceConsistentCasingInFileNames: true,
        useUnknownInCatchVariables: true,
        noEmit: true, types: ["bun"],
      },
      include: ["src/**/*.ts", "tests/**/*.ts"],
    }),
    "bunfig.toml": "env = false\n",
    ".mcp.json": json({
      mcpServers: {
        "supacloud-local": {
          command: "supacloud",
          args: ["mcp", "serve", "--project-dir", "."],
        },
      },
    }),
    ".gitignore": ["node_modules/", ".env", ".env.*", "!.env.example", ""].join("\n"),
    ".env.example": "SUPABASE_URL=http://127.0.0.1:54321\nSUPABASE_ANON_KEY=replace-with-anon-or-publishable-key\n",
    "src/client.ts": DATA_CLIENT,
    "tests/client.test.ts": DATA_CLIENT_TEST,
    "AGENTS.md": `# ${name}

This project talks to a provisioned Supabase-compatible API with
\`@supabase/supabase-js\`. It is the explicit \`--template client\` scaffold.

- Do not add \`@supacloud/app\`, \`@supacloud/compiler\`, \`@supacloud/elysia\`, or \`effect\` here.
- The forced default application stack is \`supacloud app init\` (\`minimal\`).
- Durable SQL and model recipes are \`--template command\` and \`--template model-command\`.
- Use the anon or publishable key. Never put a service-role or Management token in this client.
- Management API provision does not compile this project and does not interpret Effect.
`,
    "README.md": `# ${name}

Explicit data-plane client (\`supacloud app init --template client\`) for a
provisioned project. This scaffold depends on \`@supabase/supabase-js\` only. It
does not install \`@supacloud/app\`, the compiler, @supacloud/host, or Effect.

## Local check

\`\`\`sh
bun install
bun test tests/client.test.ts
bun run check
\`\`\`

Copy \`.env.example\` and set \`SUPABASE_URL\` to the project API URL and
\`SUPABASE_ANON_KEY\` to the anon or publishable key. Do not commit the filled
file, and do not put the service-role key in this client.

\`createDataClient\` accepts HTTPS, or HTTP only for \`127.0.0.1\` and \`localhost\`.
Realtime uses the same client's \`channel()\` against the project's
\`/realtime/v1/websocket\` endpoint. See the platform Realtime contract for which
process owns that socket.

## Default application stack

\`supacloud app init\` (template \`minimal\`) is the forced compiler + Effect
project. \`--template command\` and \`--template model-command\` are the durable
reference recipes. Do not add those dependencies to this client project.
`,
  };
}

function appFrameworkTemplate(
  name: string,
  sdkDependencies: StarterSdkDependencies,
  frontend: FrontendFramework = "react",
  governance: GovernanceProfileName = "standard",
): Record<string, string> {
  const isStarter = governance === "starter";
  const healthControllerSource = isStarter
    ? `import { Controller, Get, Module } from "@supacloud/app/core";
import { HealthResult } from "./contracts";
@Controller("/health")
export class HealthController {
  @Get("/", {
    responses: { 200: HealthResult },
    effect: false,
  })
  async health(): Promise<{ ok: boolean }> { return { ok: true }; }
}

@Module({ name: "health", tags: ["type:feature"], controllers: [HealthController] })
export class HealthModule {}
`
    : `import { Effect } from "effect";
import { Controller, Get, Module } from "@supacloud/app/core";
import { HealthResult } from "./contracts";
@Controller("/health")
export class HealthController {
  @Get("/", {
    responses: { 200: HealthResult },
    effect: { required: true, dependencies: [], errors: [], retry: "none" },
  })
  health(): Effect.Effect<{ ok: boolean }, never, never> { return Effect.succeed({ ok: true }); }
}

@Module({ name: "health", tags: ["type:feature"], controllers: [HealthController] })
export class HealthModule {}
`;
  const healthTestSource = isStarter
    ? `import { expect, test } from "bun:test";
import { HealthController } from "./health";

test("health is a public, side-effect-free operation", async () => {
  expect(await new HealthController().health()).toEqual({ ok: true });
});
`
    : `import { Effect } from "effect";
import { expect, test } from "bun:test";
import { HealthController } from "./health";

test("health is a public, side-effect-free operation", async () => {
  expect(await Effect.runPromise(new HealthController().health())).toEqual({ ok: true });
});
`;
  return {
    ...baseTemplateFiles(name, sdkDependencies, frontend, governance),
    ...(frontend === "none" ? {} : webDirectoryFiles(name, frontend, sdkDependencies)),
    "src/features/health/contracts.ts": `import { t } from "@supacloud/host";
export const HealthResult = t.Object({ ok: t.Boolean() });
`,
    "src/features/health/health.ts": healthControllerSource,
    "src/features/health/health.test.ts": healthTestSource,
    "src/app.module.ts": `import { Module } from "@supacloud/app/core";
import { HealthModule } from "./features/health/health";

@Module({ name: "application-root", tags: ["type:app"], imports: [HealthModule] })
export class AppModule {}
`,
    "scripts/sandbox.ts": `import { createLiteDevHost, createMemorySandbox } from "@supacloud/host";
import { createCompiledModules } from "../generated/application";
import { createGeneratedSliceDeps } from "../generated/slices";

export function createDemo(deps?: Record<string, unknown>) {
  if (process.env["APP_ENV"] !== "development" && process.env["APP_ENV"] !== "test") {
    throw new Error("Local adapters are restricted to development and test");
  }
  return createMemorySandbox({
    modules: createCompiledModules(),
    identity: { authenticated: true, subject: "local-demo" },
    memoryGovernance: true,
    ...(deps ? { deps } : {}),
  });
}

export function createDevApp(deps?: Record<string, unknown>) {
  if (process.env["APP_ENV"] !== "development" && process.env["APP_ENV"] !== "test") {
    throw new Error("Local adapters are restricted to development and test");
  }
  const liteUrl = process.env["SUPABASE_URL"]?.trim();
  const anonKey = process.env["SUPABASE_ANON_KEY"]?.trim();
  if (liteUrl && anonKey) {
    return createLiteDevHost({
      name: ${JSON.stringify(name)},
      modules: createCompiledModules(),
      liteUrl,
      anonKey,
      publicPaths: ["/health"],
      createSliceDeps: createGeneratedSliceDeps,
      ...(deps ? { deps } : {}),
    });
  }
  return createDemo(deps).app;
}
`,
    "zenstack/schema.zmodel": `datasource db {
  provider = "postgresql"
  url = env("DATABASE_URL")
}

plugin policy {
  provider = "@zenstackhq/plugin-policy"
}

type Principal {
  id String
  tenantId String
  @@auth()
}

enum ItemState {
  draft
  approved
}

model Item {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  title String
  state ItemState @default(draft)
  version Int @default(1)
  @@map("items")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && tenantId == auth().tenantId)
}
`,
    "AGENTS.md": `# Application changes

- Read \`.supacloud/ai-digest.md\` (or MCP resource \`supacloud://project/ai-digest\`) first for a <4KB compile-time map of all ZModel tables, RLS boundaries, governed \`@Command\` routes, and golden-path CLI commands.
- Business code and its tests belong in src/features/<feature>.
- Define domain tables, RLS policies, \`/// @ui.*\` widget hints, \`/// @pii.*\` redaction rules, \`@@meta("supacloud:transitions", ...)\` FSM guards, and \`@@meta("supacloud:hybridSearch", ...)\` RRF vector/FTS projections once in \`zenstack/schema.zmodel\`, then scaffold 3+1 model-backed slices with \`supacloud app generate --kind slice --model <Model> --permission <perm> [--ops list,detail,create,update,delete,approve] [--storage-bucket <bucket>]\`.
- Generated slice UI panels auto-register in \`web/src/features/registry.ts\` and mount in \`web/src/App.(tsx|vue|svelte)\` (React, Vue 3, or Svelte 5).
- Reuse \`STANDARD_GOVERNANCE_ERRORS\` and \`mapGovernanceError\` from \`@supacloud/app/core\`, plus \`DecoratedModelCommand\` / \`ModelCommand\` from \`@supacloud/commands\` and \`generated/models.schema.ts\` / \`generated/tx.ts\`.
- Progressive \`governance\` profiles in \`supacloud.config.ts\`: start small projects with \`governance: "starter"\` (\`simpleReads\` \`effect: false\` on read routes, optional \`--compact\` single-file slice + \`supacloud app split --target <slug>\`), and graduate to \`"standard"\` or \`"enterprise"\` without rewriting business logic.
- Static zero-proxy \`defaultAspects\` (\`@supacloud/app/aspects\`: \`defaultStructuredLogAspect\`, \`defaultTimingAspect\`, \`defaultRateLimitAspect\`, \`defaultTimeoutAspect\`) with audited \`skipAspects: [{ name, reason }]\` (\`SC4031\`/\`SC4032\`), inspectable via \`supacloud app explain --aspects\`.
- Anti-spaghetti & ratchet rules (\`SC4204\`–\`SC4209\`, \`SC4214\`–\`SC4215\`, \`SC4220\`–\`SC4222\`, \`SC4230\`–\`SC4233\`): never place DB/network I/O in \`src/shared/\`, never cross-import another feature's internal implementation (\`SC4208\` — use \`<feature>.contracts.ts\` or exported module ports), never cross-write another feature's ZModel table (\`SC4207\` — use exported ports or \`--kind tx-command\`), always bind a Durable \`@Command\` on mutation routes (\`SC4209\`), never query unprotected/PII columns via client \`.select("*")\` or directly write Command-governed tables from browser code (\`SC4214\`/\`SC4215\`), never leave dead files/commands, install local pre-commit enforcement via \`bun run hooks:install\`, and keep \`.github/workflows/supacloud-governance.yml\` passing PR Scorecard gates.
- Use @supacloud/app/core for metadata; keep UI in the selected frontend framework.
- Reuse @supacloud/js and the existing Supabase session for platform access.
- Ordinary reads use the RLS-protected Supabase client. GraphQL is opt-in.
- Cross-table business writes require trusted authorization, transactions,
  idempotency and audit. Never put service-role or Management tokens in a browser.
- Do not edit generated/. Do not rewrite historical migrations.
- Start with \`supacloud dev\` (full-stack Lite + Studio + AppHost) and MCP tools (\`supacloud mcp serve --project-dir .\`):
  1. Understand state first via \`app_context\` / \`inspect_schema\`, never guess generated schemas.
  2. Mutate features via \`app_generate_slice\` and \`app_schema_diff\`; after ZModel edits, promote reviewed forward SQL into \`supabase/migrations/\`.
  3. Verify via \`app_verify\`, \`preview_check\` (live UI + API + preview errors), \`run_rls_matrix\`, and \`test_request_as_user\` (\`target: "lite" | "app"\`).
  4. Heal & graduate progressively via \`app_heal --write\` (Autofix-First) or \`app_doctor\` -> \`app_fix\`, and graduate tiers via \`supacloud app upgrade --governance standard|enterprise\` (never weaken compiler governance).
- Graduate to managed PostgreSQL with \`supacloud app generate --kind delivery-host\`.
- Run the directly related single test file and \`git diff --check\` for daily changes.
- Do not introduce another workflow engine, DI container or session store.
`,
    "README.md": `# ${name}

Default application stack from \`supacloud app init\` (template \`minimal\`).
It installs \`@supacloud/app\`, the compiler, @supacloud/host, and Effect. The data-plane
client remains \`@supabase/supabase-js\` inside this project. Use
\`--template client\` only when you need a client-only directory.

## Local development

\`\`\`sh
bun install
bun run compile
bun test src/features/health/health.test.ts
bun run dev        # app server only (127.0.0.1:3000)
supacloud dev      # unified full-stack local dev (Lite DB/Auth/Storage/Functions + Studio + AppHost)
\`\`\`

The local server binds to 127.0.0.1:3000 and exposes GET /health.
The dev script compiles, watches and restarts after successful compilation.
Memory adapters are local-only; this is not production identity or persistence.

## Add a feature

Keep code, contracts and tests in src/features/<feature>; register modules in
src/app.module.ts. Use @supacloud/app/core, not a frontend compatibility API.
For ZModel-backed slices, run \`supacloud app generate --kind slice --model <Model> --permission <perm>\`
so contracts pick directly from \`generated/models.schema.ts\`, commands extend \`ModelCommand\`
with typed \`generated/tx.ts\`, and routes reuse \`STANDARD_GOVERNANCE_ERRORS\`.
Use \`app generate --kind resource\` when you need an explicit read-port skeleton without a model.
Both fail closed until the application supplies its data or command adapter.

## Frontend and database

@supacloud/js wraps your existing @supabase/supabase-js client. Reuse its session,
Storage and RLS-protected Postrust reads. Generated business clients can use
createAuthenticatedFetch from @supacloud/js/contracts with that same session.
Use fixed trusted HTTPS endpoints and never retry an uncertain write.

GraphQL is optional; this starter has no synthetic GraphQL schema.
For a complete persistent command/attachment example, create a separate reference
project with app init --template command. Do not install every recipe into this
application.

## Integration and delivery

createApp requires application-owned trusted identity and durable adapters.
\`bun run build\` emits \`output/supacloud/application.js\`, not a deployed server.
Keep this backend directory separate from frontend output such as \`dist/\`,
which frontend tools may clean and publish. Do not disable frontend cleanup to
preserve backend artifacts; use disjoint output directories.
Database migrations and seed data require an explicitly selected development
database and a reviewed application script; the CLI never infers a production target.
Commit generated/ after compilation. At release, check generated drift before
regeneration, then validate types, database permissions and authenticated behavior.
`,
  };
}

export function deliveryHostScaffold(name = "app"): string {
  return `import {
  createModelHost,
  type CompiledModule,
  type ModelHostActor,
  type ModelHostDatabaseFacade,
  type ModelHostIdentityAuthority,
  type ModelHostPool,
  type ModelHostPrincipal,
} from "@supacloud/host";
import { createCompiledModules } from "../generated/application";
import { createGeneratedSliceDeps } from "../generated/slices";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Verifies end-user Bearer JWTs against the project's Supabase Auth endpoint
 * (GoTrue / SupAuth). Fails closed when tenant_id cannot be established.
 */
export function createSupabaseAuthAuthority(options: {
  readonly supabaseUrl: string;
  readonly anonKey: string;
  readonly fetchImpl?: typeof fetch;
}): ModelHostIdentityAuthority<ModelHostPrincipal> {
  const baseUrl = new URL(options.supabaseUrl);
  const fetchFn = options.fetchImpl ?? globalThis.fetch;
  const permissionsByActor = new Map<string, readonly string[]>();

  return {
    async verifyHttp(request: Request): Promise<ModelHostActor | null> {
      const authHeader = request.headers.get("authorization");
      if (!authHeader || !authHeader.toLowerCase().startsWith("bearer ")) {
        return null;
      }
      const res = await fetchFn(new URL("/auth/v1/user", baseUrl), {
        method: "GET",
        headers: {
          authorization: authHeader,
          apikey: options.anonKey,
        },
      });
      if (!res.ok) return null;
      const payload: unknown = await res.json().catch(() => null);
      if (!isRecord(payload) || typeof payload["id"] !== "string" || !payload["id"]) {
        return null;
      }
      const appMeta = isRecord(payload["app_metadata"]) ? payload["app_metadata"] : undefined;
      const tenantId = typeof appMeta?.["tenant_id"] === "string" && appMeta["tenant_id"]
        ? appMeta["tenant_id"]
        : "";
      if (!tenantId) return null;
      const rawPermissions = appMeta?.["permissions"];
      const permissions: readonly string[] = Array.isArray(rawPermissions)
        ? rawPermissions.filter((item: unknown): item is string => typeof item === "string")
        : [];
      permissionsByActor.set(\`\${tenantId}:\${payload["id"]}\`, permissions);
      return { id: payload["id"], tenantId };
    },
    async resolve(actor: ModelHostActor): Promise<ModelHostPrincipal | null> {
      const permissions = permissionsByActor.get(\`\${actor.tenantId}:\${actor.id}\`);
      if (!permissions) return null;
      return Object.freeze({
        id: actor.id,
        tenantId: actor.tenantId,
        permissions,
      });
    },
  };
}

/**
 * Production graduation entrypoint binding \`createModelHost\` to your managed
 * PostgreSQL pool with non-superuser RLS role verification enabled.
 *
 * When graduating from Lite to managed PostgreSQL:
 * \`\`\`ts
 * import { createPostgresModelDatabase } from "@supacloud/db-zenstack";
 * import { schema } from "../zenstack/generated/schema"; // bunx zenstack generate
 * const database = createPostgresModelDatabase(schema, pool, { fixPostgresTimezone: false, bindJwtClaims: true });
 * \`\`\`
 */
export async function createManagedDeliveryHost(options: {
  readonly name?: string;
  readonly database: ModelHostDatabaseFacade<ModelHostPrincipal>;
  readonly pool: ModelHostPool;
  readonly authority: ModelHostIdentityAuthority<ModelHostPrincipal>;
  readonly requiredRole: string;
  readonly ownedTables?: readonly string[];
  readonly compiledModules?: CompiledModule[];
  readonly extraDeps?: Record<string, unknown>;
}) {
  return createModelHost<ModelHostPrincipal, Record<string, unknown>>({
    name: options.name ?? ${JSON.stringify(name)},
    modules: options.compiledModules ?? createCompiledModules(),
    database: options.database,
    pool: options.pool,
    requiredRole: options.requiredRole,
    ownedTables: options.ownedTables ?? [],
    verifyRole: true,
    authority: options.authority,
    createPorts: (bind) => ({
      ...createGeneratedSliceDeps(bind),
      ...(options.extraDeps ?? {}),
    }),
  });
}
`;
}

/** `minimal` is the forced compiler/Effect stack. `client` is supabase-js only. */
export function appTemplateFiles(
  name: string,
  template: "minimal" | "client",
  sdkDependencies: StarterSdkDependencies,
  frontend: FrontendFramework = "react",
  governance: GovernanceProfileName = "standard",
): Record<string, string> {
  switch (template) {
    case "client":
      return supabaseClientTemplate(name, sdkDependencies);
    case "minimal":
      return appFrameworkTemplate(name, sdkDependencies, frontend, governance);
    default:
      return assertNeverTemplate(template);
  }
}
