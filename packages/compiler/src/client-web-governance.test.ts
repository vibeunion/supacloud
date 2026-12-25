import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, mkdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import { checkProject, compileProject } from "./compile";
import {
  buildClientEnvDefineMap,
  checkClientEnvConsistency,
  generateClientEnvModule,
  generateViteEnvDts,
  lintClientCjsInterop,
} from "./client-web-governance";
import {
  collectAgentDiscoveryAssets,
  createStrictRollupOnWarn,
  supacloudVitePlugin,
  type OutputBundleEntryLike,
} from "./vite-plugin";

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

describe("client web runtime-config codegen, consistency lint, CJS interop, and Vite plugin", () => {
  test("generates client-env.ts and vite-env.d.ts for public VITE_* variables and keeps checkProject in sync", async () => {
    const root = await makeTempDir("sc-client-env-");
    const srcDir = join(root, "src");
    const outDir = join(root, "generated");
    await mkdir(srcDir, { recursive: true });

    const repo = resolve(import.meta.dir, "../../..");
    const nodeModules = join(root, "node_modules");
    await mkdir(join(nodeModules, "@supacloud"), { recursive: true });
    await symlink(join(repo, "packages/app"), join(nodeModules, "@supacloud/app"));
    await symlink(join(repo, "packages/compiler/node_modules/typebox"), join(nodeModules, "typebox"));

    await writeFile(
      join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "bundler",
          strict: true,
          experimentalDecorators: true,
          skipLibCheck: true,
          noEmit: true,
        },
        include: ["src/**/*.ts", "generated/**/*.ts"],
      }),
    );

    await writeFile(
      join(srcDir, "app.module.ts"),
      `import { Type } from "typebox";
import { Controller, Get, Module } from "@supacloud/app/core";

const ListOut = Type.Object({ items: Type.Array(Type.String()) });

@Controller("/orders")
export class OrdersController {
  @Get("/", { responses: { 200: ListOut }, effect: false })
  list() {
    return { items: [] };
  }
}

@Module({ name: "orders", tags: ["type:app"], controllers: [OrdersController] })
export class OrdersModule {}
`,
    );

    const envSchema = {
      PORT: { required: false, pattern: "^[0-9]+$" },
      STRIPE_SECRET_KEY: { required: true, secret: true },
      VITE_FA_API_URL: { required: true, pattern: "^https?://" },
      VITE_FA_IM_WEB_URL: { required: false, pattern: "^https?://" },
      VITE_FA_SUPAUTH_CLIENT_ID: { required: true },
    } as const;

    const compiled = await compileProject({
      rootDir: srcDir,
      outDir,
      envSchema,
    });
    expect(compiled.diagnostics.filter((d) => d.severity === "error")).toEqual([]);
    expect(compiled.written).toContain(join(outDir, "env.ts"));
    expect(compiled.written).toContain(join(outDir, "client-env.ts"));
    expect(compiled.written).toContain(join(outDir, "vite-env.d.ts"));

    const clientEnvTs = await readFile(join(outDir, "client-env.ts"), "utf8");
    expect(clientEnvTs).toContain("VITE_FA_API_URL");
    expect(clientEnvTs).toContain("VITE_FA_IM_WEB_URL");
    expect(clientEnvTs).toContain("VITE_FA_SUPAUTH_CLIENT_ID");
    expect(clientEnvTs).not.toContain("STRIPE_SECRET_KEY");
    expect(clientEnvTs).not.toContain("PORT");
    expect(clientEnvTs).toContain("loadSupacloudRuntimeConfig");

    const viteEnvDts = await readFile(join(outDir, "vite-env.d.ts"), "utf8");
    expect(viteEnvDts).toContain("interface ImportMetaEnv");
    expect(viteEnvDts).toContain("readonly VITE_FA_IM_WEB_URL?: string | undefined;");
    expect(viteEnvDts).not.toContain("STRIPE_SECRET_KEY");

    const checked = await checkProject({
      rootDir: srcDir,
      outDir,
      envSchema,
    });
    expect(checked.upToDate).toBe(true);
    expect(checked.mismatches).toEqual([]);

    // Dynamic import evaluation of generated client-env.ts in temp test directory:
    // verifies runtime-config overlay overrides compile-time fallback deterministically.
    const runtimeMod = (await import(join(outDir, "client-env.ts"))) as {
      readClientEnv: (source?: Record<string, unknown>) => Record<string, string | undefined>;
      loadSupacloudRuntimeConfig: (endpoint?: string, fetchImpl?: typeof fetch) => Promise<Record<string, string>>;
    };
    const fakeFetch = (async () =>
      new Response(
        JSON.stringify({
          VITE_FA_API_URL: "https://api.prod.example.com",
          VITE_FA_SUPAUTH_CLIENT_ID: "real-prod-client-uuid",
          VITE_FA_IM_WEB_URL: "https://im.prod.example.com",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      )) as unknown as typeof fetch;

    await runtimeMod.loadSupacloudRuntimeConfig("/_supacloud/runtime-config.json", fakeFetch);
    const resolved = runtimeMod.readClientEnv();
    expect(resolved["VITE_FA_API_URL"]).toBe("https://api.prod.example.com");
    expect(resolved["VITE_FA_SUPAUTH_CLIENT_ID"]).toBe("real-prod-client-uuid");
    expect(resolved["VITE_FA_IM_WEB_URL"]).toBe("https://im.prod.example.com");
    delete (globalThis as { __SUPACLOUD_RUNTIME_CONFIG__?: unknown }).__SUPACLOUD_RUNTIME_CONFIG__;
  });

  test("checkClientEnvConsistency enforces single-entry import.meta.env, key parity, and vite-env.d.ts drift", () => {
    const envSchema = {
      SECRET_TOKEN: { secret: true, required: true },
      VITE_FA_API_URL: { required: true },
      VITE_FA_IM_WEB_URL: { required: false },
    };

    const diags = checkClientEnvConsistency({
      envSchema,
      sourceFiles: [
        {
          file: "app/fa-web/src/lib/config.ts",
          content: `export const api = import.meta.env.VITE_FA_API_URL;
export const im = import.meta.env.VITE_FA_IM_WEB_URL;
export const isDev = import.meta.env.DEV;`,
        },
        {
          file: "app/fa-web/src/lib/runtime-font.ts",
          content: `export const base = import.meta.env.BASE_URL;`,
        },
        {
          file: "app/fa-web/src/pages/BusinessResourcePage.svelte",
          content: `<script lang="ts">
const leaked = import.meta.env.VITE_FA_IM_WEB_URL;
const undeclared = import.meta.env.VITE_FA_UNKNOWN_KEY;
const secret = import.meta.env.SECRET_TOKEN;
</script>`,
        },
      ],
      viteEnvDtsFiles: [
        {
          file: "app/fa-web/src/vite-env.d.ts",
          content: `interface ImportMetaEnv {
  readonly VITE_FA_API_URL: string;
  readonly VITE_FA_STALE_FLAG?: string;
}`,
        },
      ],
    });

    // Allowed config.ts & runtime-font.ts must NOT emit SC4246
    expect(diags.some((d) => d.file === "app/fa-web/src/lib/config.ts")).toBe(false);
    expect(diags.some((d) => d.file === "app/fa-web/src/lib/runtime-font.ts")).toBe(false);

    // Scattered read in BusinessResourcePage.svelte -> SC4246
    expect(
      diags.some((d) => d.errorCode === "SC4246" && d.file === "app/fa-web/src/pages/BusinessResourcePage.svelte"),
    ).toBe(true);
    // Undeclared key -> SC4210
    expect(
      diags.some((d) => d.errorCode === "SC4210" && d.message.includes("VITE_FA_UNKNOWN_KEY")),
    ).toBe(true);
    // Secret in client -> SC4213
    expect(
      diags.some((d) => d.errorCode === "SC4213" && d.message.includes("SECRET_TOKEN")),
    ).toBe(true);
    // vite-env.d.ts missing VITE_FA_IM_WEB_URL and having extra VITE_FA_STALE_FLAG -> SC4248
    const drift = diags.find((d) => d.errorCode === "SC4248");
    expect(drift).toBeDefined();
    expect(drift?.message).toContain("missing [VITE_FA_IM_WEB_URL]");
    expect(drift?.message).toContain("undeclared [VITE_FA_STALE_FLAG]");

    // Generated vite-env.d.ts produces zero drift
    const cleanDts = generateViteEnvDts(envSchema)!;
    const cleanDiags = checkClientEnvConsistency({
      envSchema,
      sourceFiles: [],
      viteEnvDtsFiles: [{ file: "generated/vite-env.d.ts", content: cleanDts }],
    });
    expect(cleanDiags).toEqual([]);
    expect(generateClientEnvModule({ PORT: { required: false } })).toBeUndefined();
  });

  test("lintClientCjsInterop flags bare CJS default import (svadmin#1072 qrcode) and allows namespace import", () => {
    const diags = lintClientCjsInterop({
      sourceFiles: [
        {
          file: "packages/ui/src/components/QRCode.svelte",
          content: `<script lang="ts">\nimport QRCode from "qrcode";\n</script>`,
        },
        {
          file: "packages/ui/src/components/QRCodeFixed.svelte",
          content: `<script lang="ts">\nimport * as QRCodeNs from "qrcode";\nconst QRCode = ("default" in QRCodeNs && QRCodeNs.default) ? QRCodeNs.default : QRCodeNs;\n</script>`,
        },
      ],
    });

    expect(diags).toHaveLength(1);
    expect(diags[0]?.errorCode).toBe("SC4247");
    expect(diags[0]?.file).toBe("packages/ui/src/components/QRCode.svelte");
    expect(diags[0]?.suggestion).toContain('import * as QRCodeNs from "qrcode"');
  });

  test("supacloudVitePlugin unifies define, dev/build Agent discovery byte-parity, strict onwarn, and JS chunk budget", async () => {
    const generatedDir = await makeTempDir("sc-vite-gen-");
    await mkdir(join(generatedDir, ".well-known"), { recursive: true });
    const expectedLlms = "# FA Workspace\n\n> Agent surface\n";
    const expectedMc = JSON.stringify({ schemaVersion: "2026-11", name: "fa-web", tools: [] }, null, 2) + "\n";
    await writeFile(join(generatedDir, "llms.txt"), expectedLlms);
    await writeFile(join(generatedDir, ".well-known", "model-context.json"), expectedMc);

    const envSchema = {
      VITE_FA_API_URL: { required: true, pattern: "^https://" },
      VITE_FA_IM_WEB_URL: { required: false },
      VITE_FA_SUPAUTH_CLIENT_ID: { required: true },
    };

    // Rejects ci-placeholder-client when rejectPlaceholders: true
    const placeholderCheck = buildClientEnvDefineMap(
      envSchema,
      {
        VITE_FA_API_URL: "https://api.example.com",
        VITE_FA_SUPAUTH_CLIENT_ID: "ci-placeholder-client",
      },
      { rejectPlaceholders: true },
    );
    expect(placeholderCheck.diagnostics.some((d) => d.code === "env-placeholder-value")).toBe(true);

    const allowedLogs: string[] = [];
    const plugin = supacloudVitePlugin({
      generatedDir,
      envSchema,
      envSource: {
        VITE_FA_API_URL: "https://api.example.com",
        VITE_FA_SUPAUTH_CLIENT_ID: "a8098c1a-f86e-11da-bd1a-00112444be1e",
      },
      rejectPlaceholders: true,
      allowedWarnings: [
        { code: "EVAL", reason: "legacy third-party pdf worker", match: "pdf.worker" },
      ],
      warningLogger: (msg) => allowedLogs.push(msg),
      maxJsChunkBytes: 600 * 1024,
    });

    const cfg = plugin.config({});
    // Every declared key (including unset optional VITE_FA_IM_WEB_URL) enters define!
    expect(cfg.define).toEqual({
      "import.meta.env.VITE_FA_API_URL": '"https://api.example.com"',
      "import.meta.env.VITE_FA_IM_WEB_URL": "undefined",
      "import.meta.env.VITE_FA_SUPAUTH_CLIENT_ID": '"a8098c1a-f86e-11da-bd1a-00112444be1e"',
    });

    // Strict onwarn allows documented rule and rejects INEFFECTIVE_DYNAMIC_IMPORT
    const onwarn = cfg.build?.rollupOptions?.onwarn ?? createStrictRollupOnWarn();
    onwarn({ code: "EVAL", message: "Use of eval in pdf.worker.js" }, () => {});
    expect(allowedLogs).toHaveLength(1);
    expect(allowedLogs[0]).toContain("legacy third-party pdf worker");
    expect(() =>
      onwarn(
        {
          code: "INEFFECTIVE_DYNAMIC_IMPORT",
          message: "intake-ocr-api.ts is dynamically imported by fa-scoped-outbox.ts but also statically imported",
        },
        () => {},
      ),
    ).toThrow("INEFFECTIVE_DYNAMIC_IMPORT");

    // Dev server middleware vs build emitFile byte-for-byte parity
    let middleware: ((req: IncomingMessage, res: ServerResponse, next: () => void) => void) | undefined;
    plugin.configureServer({
      middlewares: {
        use(fn) {
          middleware = fn;
        },
      },
    });
    expect(middleware).toBeDefined();

    function callDevMiddleware(url: string): { status: number; headers: Record<string, string>; body: string } {
      let status = 200;
      const headers: Record<string, string> = {};
      let body = "";
      const req = { url } as IncomingMessage;
      const res = {
        set statusCode(val: number) { status = val; },
        get statusCode() { return status; },
        setHeader(k: string, v: string) { headers[k.toLowerCase()] = v; },
        end(chunk?: string) { body = chunk ?? ""; },
      } as unknown as ServerResponse;
      middleware!(req, res, () => { status = 404; });
      return { status, headers, body };
    }

    const devLlms = callDevMiddleware("/llms.txt");
    const devMc = callDevMiddleware("/.well-known/model-context.json");
    const devRuntimeCfg = callDevMiddleware("/_supacloud/runtime-config.json");
    expect(devRuntimeCfg.status).toBe(200);
    expect(devRuntimeCfg.headers["cache-control"]).toBe("no-store");
    expect(JSON.parse(devRuntimeCfg.body)).toEqual({
      VITE_FA_API_URL: "https://api.example.com",
      VITE_FA_SUPAUTH_CLIENT_ID: "a8098c1a-f86e-11da-bd1a-00112444be1e",
    });

    const emittedAssets = new Map<string, string>();
    const underBudgetBundle: Record<string, OutputBundleEntryLike> = {
      "assets/index.js": {
        type: "chunk",
        fileName: "assets/index.js",
        code: "x".repeat(551 * 1024),
      },
    };
    plugin.generateBundle.call(
      {
        emitFile(file) {
          emittedAssets.set(file.fileName, String(file.source));
          return file.fileName;
        },
        error(msg) {
          throw typeof msg === "string" ? new Error(msg) : msg;
        },
      },
      {},
      underBudgetBundle,
    );

    // Byte-for-byte parity between dev middleware and build emitFile
    expect(Buffer.from(devLlms.body, "utf8").equals(Buffer.from(emittedAssets.get("llms.txt")!, "utf8"))).toBe(true);
    expect(
      Buffer.from(devMc.body, "utf8").equals(Buffer.from(emittedAssets.get(".well-known/model-context.json")!, "utf8")),
    ).toBe(true);
    expect(collectAgentDiscoveryAssets({ generatedDir }).size).toBe(2);

    // Over-budget chunk (601 KiB > 600 KiB) fails closed
    const overBudgetBundle: Record<string, OutputBundleEntryLike> = {
      "assets/BusinessResourcePage.js": {
        type: "chunk",
        fileName: "assets/BusinessResourcePage.js",
        code: "x".repeat(601 * 1024),
      },
    };
    expect(() =>
      plugin.generateBundle.call(
        {
          emitFile: () => "id",
          error(msg) {
            throw typeof msg === "string" ? new Error(msg) : msg;
          },
        },
        {},
        overBudgetBundle,
      ),
    ).toThrow("JS chunk size budget exceeded: assets/BusinessResourcePage.js");
  });
});
