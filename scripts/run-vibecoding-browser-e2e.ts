import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import * as ts from "../packages/compiler/src/typescript";
import {
  createPgliteEvalBackend as createBackend,
  type PgliteEvalBackend as LiteBackend,
} from "./lib/pglite-eval-backend";
import {
  createLiteDevHost,
  type CompiledModule,
  type ModelHostContextBinding,
  type ModelHostPrincipal,
} from "../packages/host/src/index";
import { initializeAppProject } from "../packages/cli/src/shared/tools/app-starter";
import { runAppTool } from "../packages/cli/src/shared/tools/app-tools";
import { buildMembersScaffold } from "../packages/cli/src/shared/tools/app-members";
import { buildJobSliceScaffold } from "../packages/cli/src/shared/tools/app-job-slice";
import { runTargetSmokeGate } from "../packages/cli/src/shared/tools/app-smoke";

const REPO_ROOT = resolve(import.meta.dir, "..");
const PLAYWRIGHT_ENTRY = "/opt/homebrew/lib/node_modules/playwright/index.mjs";
const CHROME_EXECUTABLE = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SVELTE_COMPILER_ENTRY = join(
  REPO_ROOT,
  "packages/web-console/node_modules/svelte/compiler/index.js",
);
const VUE_SFC_COMPILER_ENTRY = join(
  REPO_ROOT,
  "packages/web-console/node_modules/@vue/compiler-sfc/dist/compiler-sfc.cjs.js",
);

interface PlaywrightPage {
  on(event: "pageerror", listener: (err: unknown) => void): void;
  on(
    event: "response",
    listener: (res: { url: () => string; status: () => number; text: () => Promise<string> }) => void | Promise<void>,
  ): void;
  on(event: "console", listener: (msg: { type: () => string; text: () => string }) => void): void;
  goto(url: string, options?: { waitUntil?: string }): Promise<unknown>;
  waitForSelector(selector: string, options?: { timeout?: number }): Promise<unknown>;
  evaluate<T>(fn: () => T): Promise<T>;
  click(selector: string): Promise<void>;
  fill(selector: string, value: string): Promise<void>;
  waitForFunction(fn: () => boolean, arg?: unknown, options?: { timeout?: number }): Promise<unknown>;
  textContent(selector: string): Promise<string | null>;
  inputValue(selector: string): Promise<string>;
  selectOption(selector: string, value: string): Promise<string[]>;
  setInputFiles(selector: string, files: { name: string; mimeType: string; buffer: Buffer }): Promise<void>;
  getAttribute(selector: string, name: string): Promise<string | null>;
  readonly keyboard: { press(key: string): Promise<void> };
}

interface PlaywrightBrowser {
  close: () => Promise<void>;
  newPage: () => Promise<PlaywrightPage>;
}

const ORDER_ZMODEL = `datasource db {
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

enum OrderState {
  draft
  approved
}

model Customer {
  id String @id
  tenantId String @map("tenant_id")
  name String
  orders Order[]
  @@map("customers")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && tenantId == auth().tenantId)
}

model Order {
  id String @id
  tenantId String @map("tenant_id")
  ownerId String @map("owner_id")
  customerId String? @map("customer_id")
  customer Customer? @relation(fields: [customerId], references: [id])
  title String
  notes String?
  amount Int @default(10)
  state OrderState @default(draft)
  version Int @default(1)
  @@map("orders")
  @@allow("read", auth() != null && tenantId == auth().tenantId)
  @@allow("create", auth() != null && tenantId == auth().tenantId)
  @@allow("update", auth() != null && tenantId == auth().tenantId)
  @@allow("delete", auth() != null && tenantId == auth().tenantId && ownerId == auth().id)
}
`;

export interface FrameworkBrowserE2eResult {
  readonly ok: boolean;
  readonly steps: readonly string[];
  readonly signedUrlHttpStatus: number;
  readonly multiFieldEditOk: boolean;
  readonly membersFlowOk: boolean;
  readonly pageErrors: readonly string[];
}

export interface BrowserE2eReport {
  readonly version: 2;
  readonly ok: boolean;
  readonly elapsedMs: number;
  readonly reactBrowserE2e: FrameworkBrowserE2eResult;
  readonly vue3BrowserE2e: FrameworkBrowserE2eResult;
  readonly svelte5BrowserE2e: FrameworkBrowserE2eResult;
  readonly svelte5CompileCheck: {
    readonly ok: boolean;
    readonly compilerVersion: string;
    readonly compiledFiles: readonly string[];
  };
  readonly vue3SfcCheck: {
    readonly ok: boolean;
    readonly parsedFiles: readonly string[];
    readonly compiledFiles: readonly string[];
  };
}

function assertOk(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}

async function linkAppDeps(root: string): Promise<void> {
  const nm = join(root, "node_modules");
  await mkdir(join(nm, "@supacloud"), { recursive: true });
  for (const pkg of ["app", "commands", "compiler", "contracts", "db", "elysia", "host", "query"]) {
    await symlink(join(REPO_ROOT, "packages", pkg), join(nm, "@supacloud", pkg));
  }
  await symlink(join(REPO_ROOT, "packages/cli/node_modules/@supabase"), join(nm, "@supabase"));
  await symlink(join(REPO_ROOT, "packages/supacloud-js"), join(nm, "@supacloud/js"));
  for (const pkg of ["typebox", "effect", "@types"]) {
    await symlink(join(REPO_ROOT, "packages/cli/node_modules", pkg), join(nm, pkg));
  }
  await mkdir(join(nm, "@tanstack"), { recursive: true });
  await symlink(
    join(REPO_ROOT, "packages/query/node_modules/@tanstack/query-core"),
    join(nm, "@tanstack/query-core"),
  );
  await symlink(join(REPO_ROOT, "packages/web-console/node_modules/react"), join(nm, "react"));
  await symlink(
    join(REPO_ROOT, "packages/web-console/node_modules/react-dom"),
    join(nm, "react-dom"),
  );
  await symlink(join(REPO_ROOT, "packages/web-console/node_modules/svelte"), join(nm, "svelte"));
  await symlink(join(REPO_ROOT, "packages/web-console/node_modules/vue"), join(nm, "vue"));
  await symlink(join(REPO_ROOT, "packages/web-console/node_modules/@vue"), join(nm, "@vue"));
  await symlink(join(REPO_ROOT, "packages/web-console/node_modules/clsx"), join(nm, "clsx"));
  await symlink(join(REPO_ROOT, "packages/web-console/node_modules/esm-env"), join(nm, "esm-env"));
  await symlink(nm, join(root, "web/node_modules"));
}

function withCorsHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  if (!headers.has("access-control-allow-origin")) {
    headers.set("access-control-allow-origin", "*");
  }
  if (!headers.has("access-control-allow-headers")) {
    headers.set("access-control-allow-headers", "*");
  }
  if (!headers.has("access-control-allow-methods")) {
    headers.set("access-control-allow-methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

function extractVueScriptSetup(source: string, filename: string): string {
  const match = /<script\s+setup\s+lang=["']ts["']\s*>([\s\S]*?)<\/script>/.exec(source);
  assertOk(match?.[1], `Missing <script setup lang="ts"> block in ${filename}`);
  assertOk(/<template>[\s\S]*<\/template>/.test(source), `Missing balanced <template> block in ${filename}`);
  return match[1];
}

function assertTsAstClean(source: string, filename: string): void {
  const sf = ts.createSourceFile(filename, source, ts.ScriptTarget.ES2022, true);
  const parseDiagnostics = (sf as unknown as { parseDiagnostics?: readonly ts.Diagnostic[] }).parseDiagnostics ?? [];
  assertOk(
    parseDiagnostics.length === 0,
    `TypeScript syntax errors in ${filename}: ${parseDiagnostics.map((d) => ts.flattenDiagnosticMessageText(d.messageText, "\n")).join("; ")}`,
  );
}

async function compileVueSfcToTs(source: string, filename: string): Promise<string> {
  const sfcCompiler = (await import(VUE_SFC_COMPILER_ENTRY)) as {
    parse: (src: string, opts: { filename: string }) => {
      descriptor: unknown;
      errors: Array<Error | { message?: string }>;
    };
    compileScript: (
      descriptor: unknown,
      opts: { id: string; inlineTemplate: boolean; templateOptions: { id: string; filename: string } },
    ) => { content: string };
  };
  const { descriptor, errors } = sfcCompiler.parse(source, { filename });
  assertOk(
    errors.length === 0,
    `Vue SFC parse errors in ${filename}: ${errors.map((e) => (e instanceof Error ? e.message : String(e))).join("; ")}`,
  );
  const scopeId = createHash("sha256").update(filename).digest("hex").slice(0, 8);
  const compiled = sfcCompiler.compileScript(descriptor, {
    id: scopeId,
    inlineTemplate: true,
    templateOptions: { id: scopeId, filename },
  });
  return compiled.content;
}

async function runFrameworkPlaywrightE2e(
  framework: "react" | "vue" | "svelte",
): Promise<FrameworkBrowserE2eResult> {
  const root = await mkdtemp(join(tmpdir(), `supacloud-browser-e2e-${framework}-`));
  let backend: LiteBackend | undefined;
  let host: ReturnType<typeof createLiteDevHost> | undefined;
  let liteServer: ReturnType<typeof Bun.serve> | undefined;
  let webServer: ReturnType<typeof Bun.serve> | undefined;
  let browser: PlaywrightBrowser | undefined;

  try {
    await initializeAppProject({ root, name: `browser-e2e-${framework}`, template: "minimal", frontend: framework });
    await linkAppDeps(root);
    await writeFile(join(root, "zenstack/schema.zmodel"), ORDER_ZMODEL, "utf8");

    const genCustomer = await runAppTool({
      action: "generate",
      kind: "slice",
      model: "Customer",
      permission: "customers:write",
      read_permission: "customers:read",
      frontend: framework,
      root,
      format: "json",
    });
    assertOk(!genCustomer.isError, `Customer slice (${framework}) failed: ${genCustomer.content[0]?.text ?? ""}`);

    const genOrder = await runAppTool({
      action: "generate",
      kind: "slice",
      model: "Order",
      ops: "list,detail,create,update,delete,approve",
      permission: "orders:write",
      read_permission: "orders:read",
      storage_bucket: "attachments",
      with_relations: true,
      frontend: framework,
      root,
      format: "json",
    });
    assertOk(!genOrder.isError, `Order slice (${framework}) failed: ${genOrder.content[0]?.text ?? ""}`);

    const genMembers = await runAppTool({
      action: "generate",
      kind: "members",
      permission: "members:manage",
      frontend: framework,
      root,
      format: "json",
    });
    assertOk(!genMembers.isError, `Members slice (${framework}) failed: ${genMembers.content[0]?.text ?? ""}`);

    const genReports = await runAppTool({
      action: "generate",
      kind: "job-slice",
      name: "reports",
      permission: "reports:run",
      read_permission: "reports:read",
      frontend: framework,
      root,
      format: "json",
    });
    assertOk(!genReports.isError, `Reports job-slice (${framework}) failed: ${genReports.content[0]?.text ?? ""}`);

    const compileRes = await runAppTool({ action: "compile", root, format: "json" });
    assertOk(!compileRes.isError, `Compile (${framework}) failed: ${compileRes.content[0]?.text ?? ""}`);

    const bridgeToken = `browser-e2e-bridge-token-${framework}`;
    backend = await createBackend({
      host: "127.0.0.1",
      modelBridgeToken: bridgeToken,
      devPersonaPermissions: [
        "customers:read",
        "customers:write",
        "orders:read",
        "orders:write",
        "members:manage",
        "reports:read",
        "reports:run",
      ],
      log: () => {},
    });

    const customersSql = await readFile(join(root, "db/migration-candidates/customers.sql"), "utf8");
    const ordersSql = await readFile(join(root, "db/migration-candidates/orders.sql"), "utf8");
    const membersSql = await readFile(join(root, "db/migration-candidates/tenant_memberships.sql"), "utf8");
    const jobsSql = await readFile(join(root, "db/migration-candidates/background_job_runs.sql"), "utf8");
    await backend.db.exec(customersSql);
    await backend.db.exec(ordersSql);
    await backend.db.exec(membersSql);
    await backend.db.exec(jobsSql);

    const liteBackend = backend;
    liteServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        if (req.method === "OPTIONS") {
          return withCorsHeaders(new Response(null, { status: 204 }));
        }
        const res = await liteBackend.fetch(req);
        return withCorsHeaders(res);
      },
    });
    const liteOrigin = `http://127.0.0.1:${liteServer.port}`;

    const cssStubPlugin = {
      name: "stub-css",
      setup(build: { onLoad: (filter: { filter: RegExp }, cb: () => { contents: string; loader: "css" }) => void }) {
        build.onLoad({ filter: /\.css$/ }, () => ({ contents: "", loader: "css" }));
      },
    };
    const svelteCompiler = framework === "svelte"
      ? ((await import(SVELTE_COMPILER_ENTRY)) as {
          compile: (source: string, opts: { generate: "client"; filename: string }) => { js: { code: string } };
        })
      : undefined;
    const sveltePlugin = {
      name: "compile-svelte",
      setup(build: {
        onLoad: (
          filter: { filter: RegExp },
          cb: (args: { path: string }) => Promise<{ contents: string; loader: "js" }>,
        ) => void;
      }) {
        build.onLoad({ filter: /\.svelte$/ }, async (args) => {
          const source = await readFile(args.path, "utf8");
          const out = svelteCompiler!.compile(source, { generate: "client", filename: args.path });
          return { contents: out.js.code, loader: "js" };
        });
      },
    };

    const vuePlugin = {
      name: "compile-vue",
      setup(build: {
        onLoad: (
          filter: { filter: RegExp },
          cb: (args: { path: string }) => Promise<{ contents: string; loader: "ts" }>,
        ) => void;
      }) {
        build.onLoad({ filter: /\.vue$/ }, async (args) => {
          const source = await readFile(args.path, "utf8");
          const contents = await compileVueSfcToTs(source, args.path);
          return { contents, loader: "ts" };
        });
      },
    };

    const entrypoint = framework === "react" ? "web/src/main.tsx" : "web/src/main.ts";
    const bundled = await Bun.build({
      entrypoints: [join(root, entrypoint)],
      outdir: join(root, "web/dist"),
      target: "browser",
      format: "esm",
      splitting: false,
      sourcemap: "inline",
      plugins: framework === "svelte"
        ? [cssStubPlugin, sveltePlugin]
        : framework === "vue"
          ? [cssStubPlugin, vuePlugin]
          : [cssStubPlugin],
      define: {
        ...(framework === "vue"
          ? {
              __VUE_OPTIONS_API__: "true",
              __VUE_PROD_DEVTOOLS__: "false",
              __VUE_PROD_HYDRATION_MISMATCH_DETAILS__: "false",
            }
          : {}),
        "import.meta.env": JSON.stringify({
          VITE_SUPABASE_URL: liteOrigin,
          VITE_SUPABASE_ANON_KEY: backend.anonKey,
          DEV: true,
          VITE_OAUTH_PROVIDERS: "",
        }),
      },
    });
    assertOk(
      bundled.success,
      `Frontend (${framework}) Bun.build failed: ${bundled.logs.map((l) => l.message).join("; ")}`,
    );

    const appGenMod = (await import(pathToFileURL(join(root, "generated/application.ts")).href)) as {
      createCompiledModules: () => CompiledModule[];
    };
    const slicesGenMod = (await import(pathToFileURL(join(root, "generated/slices.ts")).href)) as {
      createGeneratedSliceDeps: (
        bind: (context: unknown) => Promise<ModelHostContextBinding<ModelHostPrincipal>>,
      ) => Record<string, unknown>;
    };

    host = createLiteDevHost({
      name: `browser-e2e-${framework}`,
      modules: appGenMod.createCompiledModules(),
      liteUrl: liteOrigin,
      anonKey: backend.anonKey,
      bridgeToken,
      publicPaths: ["/health"],
      fetchImpl: ((input: RequestInfo | URL, init?: RequestInit) => {
        const req = input instanceof Request ? input : new Request(String(input), init);
        return liteBackend.fetch(req);
      }) as typeof fetch,
      createSliceDeps: slicesGenMod.createGeneratedSliceDeps,
    });

    const activeHost = host;
    const distDir = join(root, "web/dist");
    webServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/" || url.pathname === "/index.html") {
          return new Response(
            `<!doctype html><html><head><meta charset="utf-8"><title>SupaCloud ${framework} E2E</title></head><body><div id="root"></div><script type="module" src="/assets/main.js"></script></body></html>`,
            { status: 200, headers: { "content-type": "text/html; charset=utf-8" } },
          );
        }
        if (url.pathname.startsWith("/assets/")) {
          const assetName = url.pathname.slice("/assets/".length);
          const file = Bun.file(join(distDir, assetName));
          if (await file.exists()) {
            const contentType = assetName.endsWith(".css")
              ? "text/css; charset=utf-8"
              : "application/javascript; charset=utf-8";
            return new Response(file, { status: 200, headers: { "content-type": contentType } });
          }
          return new Response("Not found", { status: 404 });
        }
        if (url.pathname.startsWith("/api")) {
          const rewrittenPath = url.pathname.replace(/^\/api/, "") || "/";
          const targetUrl = new URL(`${rewrittenPath}${url.search}`, url.origin);
          const bodyBuf = req.method === "GET" || req.method === "HEAD" ? undefined : await req.arrayBuffer();
          const forwarded = new Request(targetUrl.toString(), {
            method: req.method,
            headers: req.headers,
            body: bodyBuf && bodyBuf.byteLength > 0 ? bodyBuf : undefined,
          });
          return activeHost.handle(forwarded);
        }
        return new Response("Not found", { status: 404 });
      },
    });
    const webOrigin = `http://127.0.0.1:${webServer.port}`;

    const pwMod = (await import(PLAYWRIGHT_ENTRY)) as {
      chromium: { launch: (opts: { headless: boolean; executablePath: string }) => Promise<PlaywrightBrowser> };
    };
    browser = await pwMod.chromium.launch({
      headless: true,
      executablePath: CHROME_EXECUTABLE,
    });

    const page = await browser.newPage();
    const pageErrors: string[] = [];
    const failedResponses: string[] = [];
    page.on("pageerror", (err: unknown) => {
      pageErrors.push(err instanceof Error ? err.message : String(err));
    });
    page.on("response", async (res: { url: () => string; status: () => number; text: () => Promise<string> }) => {
      if (res.status() >= 400) {
        const body = await res.text().catch(() => "");
        failedResponses.push(`${res.status()} ${res.url()} => ${body.slice(0, 300)}`);
      }
    });

    const steps: string[] = [];
    const consoleErrors: string[] = [];
    page.on("console", (msg: { type: () => string; text: () => string }) => {
      if (msg.type() === "error" || msg.type() === "warning") {
        consoleErrors.push(`${msg.type()}: ${msg.text()}`);
      }
    });
    await page.goto(webOrigin, { waitUntil: "networkidle" });

    try {
      await page.waitForSelector('[data-testid="dev-persona-userA"]', { timeout: 15_000 });
    } catch (err) {
      const bodyText = await page.evaluate(() => document.body.innerText).catch(() => "");
      throw new Error(
        `[${framework}] dev-persona-userA missing (${err instanceof Error ? err.message : String(err)}); pageErrors=${JSON.stringify(pageErrors)}; console=${JSON.stringify(consoleErrors)}; failedResponses=${JSON.stringify(failedResponses)}; body=${JSON.stringify(bodyText)}`,
      );
    }
    await page.click('[data-testid="dev-persona-userA"]');
    steps.push("signed_in_dev_persona_userA");

    await page.waitForSelector('[data-testid="workspace-sidebar"]', { timeout: 15_000 });
    await page.waitForSelector('[data-testid="api-health-badge"]', { timeout: 15_000 });
    await page.click('[data-testid="nav-slice-orders"]');
    await page.waitForSelector('[data-testid="slice-panel"]', { timeout: 15_000 });
    steps.push("navigated_to_orders_panel");

    // Inline field validation on empty submit
    await page.click('[data-testid="slice-create-submit"]');
    await page.waitForSelector('[data-testid="slice-field-error-title"]', { timeout: 10_000 });
    const emptyRowCount = await page.evaluate(() => document.querySelectorAll('[data-testid="slice-row"]').length);
    assertOk(emptyRowCount === 0, `[${framework}] Expected 0 rows after invalid empty submit, got ${emptyRowCount}`);
    steps.push("verified_inline_field_validation");

    await page.fill('[data-testid="slice-create-form"] input[placeholder*="title"]', "Browser E2E Order");
    await page.click('[data-testid="slice-create-submit"]');
    try {
      await page.waitForFunction(
        () => document.querySelectorAll('[data-testid="slice-row"]').length === 1
          && (document.body.textContent ?? "").includes("Browser E2E Order"),
        undefined,
        { timeout: 10_000 },
      );
    } catch (err) {
      const sliceErr = await page.textContent('[data-testid="slice-error"]').catch(() => null);
      const bodyText = await page.evaluate(() => document.body.innerText).catch(() => "");
      throw new Error(
        `[${framework}] Create row check failed (${err instanceof Error ? err.message : String(err)}); sliceError=${JSON.stringify(sliceErr)}; failedResponses=${JSON.stringify(failedResponses)}; pageErrors=${JSON.stringify(pageErrors)}; body=${JSON.stringify(bodyText)}`,
      );
    }
    steps.push("created_order_row");

    // Multi-field inline edit (title + notes + amount)
    await page.click('[data-testid="slice-edit-btn"]');
    await page.fill('[data-testid="slice-edit-input"]', "Browser E2E Order Updated");
    await page.fill('[data-testid="slice-edit-notes"]', "multi-field note");
    await page.fill('[data-testid="slice-edit-amount"]', "42");
    await page.click('[data-testid="slice-save-btn"]');
    await page.waitForFunction(
      () => (document.body.textContent ?? "").includes("Browser E2E Order Updated"),
      undefined,
      { timeout: 15_000 },
    );
    await page.click('[data-testid="slice-edit-btn"]');
    const persistedNotes = await page.inputValue('[data-testid="slice-edit-notes"]');
    const persistedAmount = await page.inputValue('[data-testid="slice-edit-amount"]');
    assertOk(persistedNotes === "multi-field note", `[${framework}] Expected persisted notes="multi-field note", got ${JSON.stringify(persistedNotes)}`);
    assertOk(persistedAmount === "42", `[${framework}] Expected persisted amount="42", got ${JSON.stringify(persistedAmount)}`);
    await page.click('[data-testid="slice-edit-form"] button:has-text("Cancel")');
    steps.push("updated_order_multi_field");

    await page.click('[data-testid="slice-approve-btn"]');
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="slice-row"]')?.textContent ?? "").includes("approved"),
      undefined,
      { timeout: 15_000 },
    );
    steps.push("approved_order_row");

    await page.waitForFunction(
      () => {
        const badge = document.querySelector('[data-testid="slice-row-status"]')?.textContent ?? "";
        const meta = document.querySelector('[data-testid="slice-row-meta"]')?.textContent ?? "";
        return badge.includes("approved") && meta.includes("multi-field note") && meta.includes("42");
      },
      undefined,
      { timeout: 15_000 },
    );
    await page.click('[data-testid="slice-detail-btn"]');
    await page.waitForFunction(
      () => {
        const drawer = document.querySelector('[data-testid="slice-detail-drawer"]')?.textContent ?? "";
        return drawer.includes("Browser E2E Order Updated")
          && drawer.includes("multi-field note")
          && drawer.includes("42");
      },
      undefined,
      { timeout: 15_000 },
    );
    const detailHash = await page.evaluate(() => window.location.hash);
    assertOk(
      /^#\/slice\/orders\/.+/.test(detailHash),
      `[${framework}] Expected deep-link hash #/slice/orders/<id>, got ${JSON.stringify(detailHash)}`,
    );
    await page.keyboard.press("Escape");
    await page.waitForFunction(
      () => document.querySelector('[data-testid="slice-detail-drawer"]') === null
        && window.location.hash === "#/slice/orders",
      undefined,
      { timeout: 10_000 },
    );
    steps.push("verified_typed_row_deeplink_and_escape_dismiss");

    await page.setInputFiles('[data-testid="slice-upload-input"]', {
      name: "receipt.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("wave4-browser-e2e"),
    });
    await page.waitForSelector('[data-testid="slice-signed-url"] a', { timeout: 15_000 });
    const signedHref = await page.getAttribute('[data-testid="slice-signed-url"] a', "href");
    assertOk(signedHref && signedHref.includes("/storage/v1/object/sign/"), `[${framework}] Unexpected signed URL: ${String(signedHref)}`);
    const resolvedSignedUrl = signedHref.startsWith("http")
      ? signedHref
      : new URL(signedHref, liteOrigin).toString();
    const signedRes = await fetch(resolvedSignedUrl);
    assertOk(signedRes.status === 200, `[${framework}] Signed URL fetch returned ${signedRes.status}`);
    const signedBody = await signedRes.text();
    assertOk(signedBody === "wave4-browser-e2e", `[${framework}] Unexpected signed download body: ${signedBody}`);
    steps.push("uploaded_and_verified_signed_storage_url");

    await page.click('[data-testid="dev-persona-userB"]');
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="slice-row"]').length === 0,
      undefined,
      { timeout: 15_000 },
    );
    steps.push("verified_tenant_b_rls_isolation");

    await page.click('[data-testid="dev-persona-userA"]');
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="slice-row"]').length === 1,
      undefined,
      { timeout: 15_000 },
    );

    // Server-side search (?q=Zeta) and sort (?sortBy=title&sortDir=desc) via @Get("/query")
    await page.fill('[data-testid="slice-create-form"] input[placeholder*="title"]', "Zeta Search Target");
    await page.click('[data-testid="slice-create-submit"]');
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="slice-row"]').length === 2,
      undefined,
      { timeout: 15_000 },
    );
    await page.fill('[data-testid="slice-search-input"]', "Zeta");
    try {
      await page.waitForFunction(
        () => {
          const rows = document.querySelectorAll('[data-testid="slice-row"]');
          return rows.length === 1 && (rows[0]?.textContent ?? "").includes("Zeta Search Target");
        },
        undefined,
        { timeout: 15_000 },
      );
    } catch (err) {
      const rowTexts = await page.evaluate(() =>
        Array.from(document.querySelectorAll('[data-testid="slice-row"]')).map((el) => el.textContent ?? ""),
      ).catch(() => []);
      throw new Error(
        `[${framework}] Search q=Zeta failed (${err instanceof Error ? err.message : String(err)}); rows=${JSON.stringify(rowTexts)}; failedResponses=${JSON.stringify(failedResponses)}; pageErrors=${JSON.stringify(pageErrors)}; console=${JSON.stringify(consoleErrors)}`,
      );
    }
    await page.fill('[data-testid="slice-search-input"]', "");
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="slice-row"]').length === 2,
      undefined,
      { timeout: 15_000 },
    );
    await page.selectOption('[data-testid="slice-sort-by"]', "title");
    await page.selectOption('[data-testid="slice-sort-dir"]', "desc");
    await page.waitForFunction(
      () => {
        const rows = document.querySelectorAll('[data-testid="slice-row"]');
        return rows.length === 2 && (rows[0]?.textContent ?? "").includes("Zeta Search Target");
      },
      undefined,
      { timeout: 15_000 },
    );
    steps.push("verified_server_search_and_sort");

    // Table view toggle + column sort + bulk selection bar + confirm delete dialog + empty state
    await page.click('[data-testid="slice-view-table"]');
    await page.waitForSelector('[data-testid="slice-table"]', { timeout: 10_000 });
    await page.click('[data-testid="slice-col-sort-title"]');
    await page.click('[data-testid="slice-select-row"]');
    await page.waitForSelector('[data-testid="slice-bulk-bar"]', { timeout: 10_000 });
    await page.click('[data-testid="slice-view-list"]');
    await page.waitForSelector('[data-testid="slice-row"]', { timeout: 10_000 });
    steps.push("verified_table_sort_and_bulk_bar");

    await page.click('[data-testid="slice-delete-btn"]');
    await page.waitForSelector('[data-testid="slice-confirm-dialog"]', { timeout: 10_000 });
    await page.click('[data-testid="slice-confirm-ok"]');
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="slice-row"]').length === 1,
      undefined,
      { timeout: 10_000 },
    );
    await page.click('[data-testid="slice-delete-btn"]');
    await page.waitForSelector('[data-testid="slice-confirm-dialog"]', { timeout: 10_000 });
    await page.click('[data-testid="slice-confirm-ok"]');
    await page.waitForSelector('[data-testid="slice-empty-state"]', { timeout: 10_000 });
    steps.push("deleted_order_rows_via_confirm_dialog_and_verified_empty_state");

    // Live Members & RBAC workflow via auto-bound createMembersSlicePort
    await page.click('[data-testid="nav-slice-members"]');
    await page.waitForSelector('[data-testid="members-panel"]', { timeout: 15_000 });
    await page.fill('[data-testid="members-invite-email"]', "teammate@example.com");
    await page.click('[data-testid="members-invite-submit"]');
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="members-row"]')?.textContent ?? "").includes("teammate@example.com"),
      undefined,
      { timeout: 15_000 },
    );
    steps.push("invited_tenant_member");

    await page.click('[data-testid="members-toggle-admin"]');
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="members-row"]')?.textContent ?? "").includes("admin"),
      undefined,
      { timeout: 15_000 },
    );
    steps.push("promoted_member_to_admin");

    await page.click('[data-testid="members-revoke-btn"]');
    await page.waitForFunction(
      () => (document.querySelector('[data-testid="members-row"]')?.textContent ?? "").includes("revoked"),
      undefined,
      { timeout: 15_000 },
    );
    steps.push("revoked_member");

    await page.click('[data-testid="dev-persona-userB"]');
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="members-row"]').length === 0,
      undefined,
      { timeout: 15_000 },
    );
    steps.push("verified_members_cross_tenant_isolation");

    // Live Async Job-Slice workflow via auto-bound createJobSlicePort
    await page.click('[data-testid="dev-persona-userA"]');
    await page.click('[data-testid="nav-slice-reports"]');
    await page.waitForSelector('[data-testid="job-panel"]', { timeout: 15_000 });
    await page.waitForSelector('[data-testid="job-empty-state"]', { timeout: 10_000 });
    await page.fill('[data-testid="job-payload-input"]', "monthly-export");
    await page.click('[data-testid="job-enqueue-submit"]');
    await page.waitForFunction(
      () => {
        const row = document.querySelector('[data-testid="job-row"]')?.textContent ?? "";
        return row.includes("queued") && row.includes("monthly-export");
      },
      undefined,
      { timeout: 15_000 },
    );
    await page.click('[data-testid="job-run-btn"]');
    await page.waitForFunction(
      () => {
        const status = document.querySelector('[data-testid="job-row-status"]')?.textContent ?? "";
        const row = document.querySelector('[data-testid="job-row"]')?.textContent ?? "";
        const logs = document.querySelector('[data-testid="job-row-logs"]')?.textContent ?? "";
        return status.includes("completed") && row.includes("100%") && logs.includes("completed");
      },
      undefined,
      { timeout: 15_000 },
    );
    await page.fill('[data-testid="job-payload-input"]', "due-batch");
    await page.click('[data-testid="job-enqueue-submit"]');
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="job-row"]').length === 2,
      undefined,
      { timeout: 15_000 },
    );
    await page.click('[data-testid="job-process-due-btn"]');
    await page.waitForFunction(
      () => {
        const statuses = Array.from(document.querySelectorAll('[data-testid="job-row-status"]')).map((el) => el.textContent ?? "");
        return statuses.length === 2 && statuses.every((s) => s.includes("completed"));
      },
      undefined,
      { timeout: 15_000 },
    );
    await page.click('[data-testid="dev-persona-userB"]');
    await page.waitForFunction(
      () => document.querySelectorAll('[data-testid="job-row"]').length === 0,
      undefined,
      { timeout: 15_000 },
    );
    steps.push("verified_live_job_slice_enqueue_run_process_due_logs_and_rls");

    assertOk(pageErrors.length === 0, `[${framework}] Uncaught browser page errors: ${pageErrors.join("; ")}`);

    const uiTestsProc = Bun.spawnSync(
      [
        process.execPath,
        "test",
        "web/src/features/orders/OrdersPanel.test.ts",
        "web/src/features/members/MembersPanel.test.ts",
        "web/src/features/reports/ReportsPanel.test.ts",
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    assertOk(
      uiTestsProc.exitCode === 0,
      `[${framework}] Generated UI panel tests failed:\n${uiTestsProc.stdout.toString()}\n${uiTestsProc.stderr.toString()}`,
    );
    steps.push("ran_generated_panel_tests");

    const smoke = await runTargetSmokeGate({
      root,
      apiUrl: `${webOrigin}/api`,
      liteUrl: liteOrigin,
    });
    assertOk(
      smoke.ok
        && smoke.targetKind === "local-lite"
        && smoke.leakedDistFiles.length === 0
        && smoke.checks.some((c) => c.name === "invalid_token_rejected" && c.ok),
      `[${framework}] Live TargetSmokeGate failed: ${JSON.stringify(smoke)}`,
    );
    steps.push("passed_live_target_smoke_gate");

    return {
      ok: true,
      steps,
      signedUrlHttpStatus: signedRes.status,
      multiFieldEditOk: true,
      membersFlowOk: true,
      pageErrors,
    };
  } finally {
    if (browser) await browser.close();
    webServer?.stop(true);
    liteServer?.stop(true);
    await host?.destroy();
    await backend?.close();
    await rm(root, { recursive: true, force: true });
  }
}

async function verifySvelte5Templates(): Promise<BrowserE2eReport["svelte5CompileCheck"]> {
  const root = await mkdtemp(join(tmpdir(), "supacloud-browser-e2e-svelte-"));
  try {
    await initializeAppProject({ root, name: "svelte-e2e", template: "minimal", frontend: "svelte" });
    await writeFile(join(root, "zenstack/schema.zmodel"), ORDER_ZMODEL, "utf8");
    const genOrder = await runAppTool({
      action: "generate",
      kind: "slice",
      model: "Order",
      ops: "list,detail,create,update,delete,approve",
      permission: "orders:approve",
      read_permission: "orders:read",
      storage_bucket: "attachments",
      with_relations: true,
      root,
      format: "json",
    });
    assertOk(!genOrder.isError, `Svelte Order slice failed: ${genOrder.content[0]?.text ?? ""}`);

    const members = buildMembersScaffold({ root, frontend: "svelte" });
    const membersPanelFile = members.files.find((f) => f.path.endsWith("MembersPanel.svelte"));
    assertOk(membersPanelFile, "Expected MembersPanel.svelte");

    const reports = buildJobSliceScaffold({
      root,
      name: "reports",
      permission: "reports:run",
      readPermission: "reports:read",
      frontend: "svelte",
    });
    const reportsPanelFile = reports.files.find((f) => f.path.endsWith("ReportsPanel.svelte"));
    assertOk(reportsPanelFile, "Expected ReportsPanel.svelte");

    assertOk(existsSync(join(root, "web/src/styles/tokens.css")), "Expected web/src/styles/tokens.css for Svelte");
    assertOk(existsSync(join(root, "web/src/lib/ui-primitives.ts")), "Expected web/src/lib/ui-primitives.ts for Svelte");

    const svelteCompiler = (await import(SVELTE_COMPILER_ENTRY)) as {
      VERSION: string;
      compile: (source: string, opts: { generate: "client"; filename: string }) => { js: { code: string } };
    };

    const svelteFiles: readonly [string, string][] = [
      ["web/src/App.svelte", await readFile(join(root, "web/src/App.svelte"), "utf8")],
      ["web/src/components/AuthShell.svelte", await readFile(join(root, "web/src/components/AuthShell.svelte"), "utf8")],
      ["web/src/features/orders/OrdersPanel.svelte", await readFile(join(root, "web/src/features/orders/OrdersPanel.svelte"), "utf8")],
      [membersPanelFile.path, membersPanelFile.content],
      [reportsPanelFile.path, reportsPanelFile.content],
    ];

    const compiledFiles: string[] = [];
    for (const [relPath, source] of svelteFiles) {
      const result = svelteCompiler.compile(source, { generate: "client", filename: relPath });
      assertOk(result.js.code.trim().length > 0, `Empty Svelte compiled JS for ${relPath}`);
      compiledFiles.push(relPath);
    }

    assertOk(
      svelteFiles[1]![1].includes("resetPasswordForEmail") && svelteFiles[1]![1].includes("signInWithOAuth"),
      "AuthShell.svelte missing reset password or OAuth hooks",
    );
    assertOk(
      svelteFiles[2]![1].includes("relation-select-customerId")
        && svelteFiles[2]![1].includes("slice-upload-input")
        && svelteFiles[2]![1].includes("slice-row-status")
        && svelteFiles[2]![1].includes("slice-row-meta")
        && svelteFiles[2]![1].includes("slice-detail-btn")
        && svelteFiles[2]![1].includes("slice-detail-drawer")
        && svelteFiles[2]![1].includes("slice-view-table")
        && svelteFiles[2]![1].includes("slice-table")
        && svelteFiles[2]![1].includes("slice-bulk-bar")
        && svelteFiles[2]![1].includes("slice-confirm-dialog")
        && svelteFiles[2]![1].includes("slice-empty-state")
        && svelteFiles[2]![1].includes("formatFieldValue")
        && svelteFiles[2]![1].includes("statusBadgeClass"),
      "OrdersPanel.svelte missing Wave 7 FK selector, storage upload, table/bulk/confirm/empty UI, or detail drawer",
    );

    return {
      ok: true,
      compilerVersion: svelteCompiler.VERSION,
      compiledFiles,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function verifyVue3Templates(): Promise<BrowserE2eReport["vue3SfcCheck"]> {
  const root = await mkdtemp(join(tmpdir(), "supacloud-browser-e2e-vue-"));
  try {
    await initializeAppProject({ root, name: "vue-e2e", template: "minimal", frontend: "vue" });
    await linkAppDeps(root);
    await writeFile(join(root, "zenstack/schema.zmodel"), ORDER_ZMODEL, "utf8");
    const genOrder = await runAppTool({
      action: "generate",
      kind: "slice",
      model: "Order",
      ops: "list,detail,create,update,delete,approve",
      permission: "orders:approve",
      read_permission: "orders:read",
      storage_bucket: "attachments",
      with_relations: true,
      root,
      format: "json",
    });
    assertOk(!genOrder.isError, `Vue Order slice failed: ${genOrder.content[0]?.text ?? ""}`);

    const members = buildMembersScaffold({ root, frontend: "vue" });
    for (const f of members.files) {
      const targetPath = join(root, f.path);
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, f.content, "utf8");
    }
    const membersPanelFile = members.files.find((f) => f.path.endsWith("MembersPanel.vue"));
    assertOk(membersPanelFile, "Expected MembersPanel.vue");

    const reports = buildJobSliceScaffold({
      root,
      name: "reports",
      permission: "reports:run",
      readPermission: "reports:read",
      frontend: "vue",
    });
    for (const f of reports.files) {
      const targetPath = join(root, f.path);
      await mkdir(dirname(targetPath), { recursive: true });
      await writeFile(targetPath, f.content, "utf8");
    }
    const reportsPanelFile = reports.files.find((f) => f.path.endsWith("ReportsPanel.vue"));
    assertOk(reportsPanelFile, "Expected ReportsPanel.vue");

    assertOk(existsSync(join(root, "web/src/styles/tokens.css")), "Expected web/src/styles/tokens.css for Vue");
    assertOk(existsSync(join(root, "web/src/lib/ui-primitives.ts")), "Expected web/src/lib/ui-primitives.ts for Vue");

    const vueFiles: readonly [string, string][] = [
      ["web/src/App.vue", await readFile(join(root, "web/src/App.vue"), "utf8")],
      ["web/src/components/AuthShell.vue", await readFile(join(root, "web/src/components/AuthShell.vue"), "utf8")],
      ["web/src/features/orders/OrdersPanel.vue", await readFile(join(root, "web/src/features/orders/OrdersPanel.vue"), "utf8")],
      [membersPanelFile.path, membersPanelFile.content],
      [reportsPanelFile.path, reportsPanelFile.content],
    ];

    const parsedFiles: string[] = [];
    const compiledFiles: string[] = [];
    for (const [relPath, source] of vueFiles) {
      const script = extractVueScriptSetup(source, relPath);
      assertTsAstClean(script, `${relPath}.ts`);
      parsedFiles.push(relPath);
      const compiled = await compileVueSfcToTs(source, relPath);
      assertOk(compiled.trim().length > 0, `Empty Vue SFC compiled output for ${relPath}`);
      compiledFiles.push(relPath);
    }

    assertOk(
      vueFiles[1]![1].includes("resetPasswordForEmail") && vueFiles[1]![1].includes("signInWithOAuth"),
      "AuthShell.vue missing reset password or OAuth hooks",
    );
    assertOk(
      vueFiles[2]![1].includes("relation-select-customerId")
        && vueFiles[2]![1].includes("slice-upload-input")
        && vueFiles[2]![1].includes("slice-edit-notes")
        && vueFiles[2]![1].includes("slice-edit-amount")
        && vueFiles[2]![1].includes("slice-search-input")
        && vueFiles[2]![1].includes("slice-sort-by")
        && vueFiles[2]![1].includes("slice-sort-dir")
        && vueFiles[2]![1].includes("slice-page-next")
        && vueFiles[2]![1].includes("slice-row-status")
        && vueFiles[2]![1].includes("slice-row-meta")
        && vueFiles[2]![1].includes("slice-detail-btn")
        && vueFiles[2]![1].includes("slice-detail-drawer")
        && vueFiles[2]![1].includes("slice-view-table")
        && vueFiles[2]![1].includes("slice-table")
        && vueFiles[2]![1].includes("slice-bulk-bar")
        && vueFiles[2]![1].includes("slice-confirm-dialog")
        && vueFiles[2]![1].includes("slice-empty-state")
        && vueFiles[2]![1].includes("formatFieldValue")
        && vueFiles[2]![1].includes("statusBadgeClass"),
      "OrdersPanel.vue missing Wave 7 FK selector, multi-field edit, storage upload, table/bulk/confirm/empty UI, or detail drawer",
    );
    assertOk(
      vueFiles[3]![1].includes("members-invite-email") && vueFiles[3]![1].includes("members-toggle-admin"),
      "MembersPanel.vue missing Members RBAC test hooks",
    );
    assertOk(
      vueFiles[4]![1].includes("job-panel") && vueFiles[4]![1].includes("job-enqueue-submit"),
      "ReportsPanel.vue missing Job-Slice test hooks",
    );

    const vueUiTestsProc = Bun.spawnSync(
      [
        process.execPath,
        "test",
        "web/src/features/orders/OrdersPanel.test.ts",
        "web/src/features/members/MembersPanel.test.ts",
        "web/src/features/reports/ReportsPanel.test.ts",
      ],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    assertOk(
      vueUiTestsProc.exitCode === 0,
      `[vue] Generated UI panel tests failed:\n${vueUiTestsProc.stdout.toString()}\n${vueUiTestsProc.stderr.toString()}`,
    );

    return {
      ok: true,
      parsedFiles,
      compiledFiles,
    };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function runVibecodingBrowserE2e(): Promise<BrowserE2eReport> {
  const start = performance.now();
  const [reactBrowserE2e, vue3BrowserE2e, svelte5BrowserE2e, svelte5CompileCheck, vue3SfcCheck] = await Promise.all([
    runFrameworkPlaywrightE2e("react"),
    runFrameworkPlaywrightE2e("vue"),
    runFrameworkPlaywrightE2e("svelte"),
    verifySvelte5Templates(),
    verifyVue3Templates(),
  ]);
  return {
    version: 2,
    ok: reactBrowserE2e.ok && vue3BrowserE2e.ok && svelte5BrowserE2e.ok && svelte5CompileCheck.ok && vue3SfcCheck.ok,
    elapsedMs: Math.round(performance.now() - start),
    reactBrowserE2e,
    vue3BrowserE2e,
    svelte5BrowserE2e,
    svelte5CompileCheck,
    vue3SfcCheck,
  };
}

if (import.meta.main) {
  const report = await runVibecodingBrowserE2e();
  console.log(JSON.stringify(report, null, 2));
  if (!report.ok) {
    process.exitCode = 1;
  }
}
