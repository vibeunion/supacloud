import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { createApplication as createBunNativeApp } from "./index";
import { createApplication as createElysiaApp } from "../../elysia/src/index";
import {
  compileDerivedDeliveryBinary,
  compileProject,
  compileStandaloneBunBinary,
} from "../../compiler/src/index";
import { FIXTURE_TSCONFIG, RUNTIME_SOURCE } from "../../compiler/src/fixtures/runtime-source";

describe("Dual-Host (@supacloud/host vs @supacloud/elysia) & --compile --bytecode --trim AOT parity", () => {
  let projectDir: string;
  let generatedAppPath: string;

  beforeAll(async () => {
    projectDir = await mkdtemp(join(tmpdir(), "sc-dual-host-parity-"));
    await mkdir(join(projectDir, "node_modules/@supacloud"), { recursive: true });
    await symlink(
      resolve(import.meta.dir, "../../compiler/node_modules/typebox"),
      join(projectDir, "node_modules/typebox"),
    );
    await symlink(
      resolve(import.meta.dir, ".."),
      join(projectDir, "node_modules/@supacloud/host"),
    );
    await symlink(
      resolve(import.meta.dir, "../../elysia/node_modules/elysia"),
      join(projectDir, "node_modules/elysia"),
    );
    await mkdir(join(projectDir, "src"), { recursive: true });

    await writeFile(join(projectDir, "tsconfig.json"), FIXTURE_TSCONFIG, "utf8");

    await writeFile(
      join(projectDir, "src/runtime.ts"),
      [
        RUNTIME_SOURCE,
        "export const Param = (_name?: string | Record<string, unknown>) => (..._args: unknown[]) => {};",
        "export const Cookie = (_name?: string) => (..._args: unknown[]) => {};",
      ].join("\n"),
      "utf8",
    );

    await writeFile(
      join(projectDir, "src/contracts.ts"),
      `import { Type } from "typebox";
import { t } from "@supacloud/host";

export const ItemParams = Type.Object({
  id: Type.String({ minLength: 1 }),
}, { additionalProperties: false });

export const EchoHeaders = t.Object({
  "x-client-version": t.Numeric(),
});

export const EchoCookies = Type.Object({
  session_tier: Type.String({ minLength: 1 }),
});

export const CreateItemBody = Type.Object({
  title: Type.String({ minLength: 2 }),
  tags: Type.Tuple([Type.String(), Type.Number()]),
  attributes: Type.Record(Type.String(), Type.String()),
}, { additionalProperties: false });

export const ItemResponse = Type.Object({
  id: Type.String(),
  title: Type.String(),
  version: Type.Number(),
  tier: Type.String(),
  tagSummary: Type.String(),
  attrCount: Type.Number(),
}, { additionalProperties: false });

export const HealthResponse = Type.Object({
  ok: Type.Boolean(),
}, { additionalProperties: false });
`,
      "utf8",
    );

    await writeFile(
      join(projectDir, "src/app.module.ts"),
      `import {
  Body,
  Controller,
  Cookie,
  Get,
  Headers,
  Injectable,
  Module,
  Param,
  Post,
} from "./runtime";
import {
  CreateItemBody,
  EchoCookies,
  EchoHeaders,
  HealthResponse,
  ItemParams,
  ItemResponse,
} from "./contracts";

@Injectable()
export class ItemService {
  build(
    id: string,
    title: string,
    version: number,
    tier: string,
    tags: [string, number],
    attributes: Record<string, string>,
  ) {
    return {
      id,
      title,
      version,
      tier,
      tagSummary: \`\${tags[0]}:\${tags[1]}\`,
      attrCount: Object.keys(attributes).length,
      internalDatabaseSecret: "must-be-stripped-by-normalize",
    };
  }
}

@Controller("/items")
export class ItemController {
  constructor(private readonly items: ItemService) {}

  @Post("/:id", {
    params: ItemParams,
    headers: EchoHeaders,
    cookie: EchoCookies,
    body: CreateItemBody,
    response: ItemResponse,
  })
  async create(
    @Param("id") id: string,
    @Headers("x-client-version") version: number,
    @Cookie("session_tier") tier: string,
    @Body()
    body: {
      title: string,
      tags: [string, number],
      attributes: Record<string, string>,
    },
  ) {
    return this.items.build(
      id,
      body.title,
      version,
      tier,
      body.tags,
      body.attributes,
    );
  }

  @Get("/health", { response: HealthResponse })
  health() {
    return { ok: true };
  }
}

@Module({
  name: "AppModule",
  providers: [ItemService],
  controllers: [ItemController],
})
export class AppModule {}
`,
      "utf8",
    );

    const outDir = join(projectDir, "generated");
    // Compile ONCE using default compiler options (hostTarget defaults to "bun-native" with omitRuntimeSchemas: true)
    const compiled = await compileProject({
      rootDir: join(projectDir, "src"),
      outDir,
      requireStaticAot: true,
    });
    const errors = compiled.diagnostics.filter((d) => d.severity === "error");
    expect(errors).toEqual([]);

    generatedAppPath = join(outDir, "application.ts");
    const generatedCode = await readFile(generatedAppPath, "utf8");
    expect(generatedCode).toContain("__aotDecodeHeaders_");
    expect(generatedCode).toContain("__aotDecodeCookie_");
  }, 30_000);

  afterAll(async () => {
    if (projectDir) {
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  test("executes the exact same default AOT artifact identically on @supacloud/host and @supacloud/elysia", async () => {
    const mod = (await import(pathToFileURL(generatedAppPath).href)) as {
      createCompiledModules: () => NonNullable<Parameters<typeof createBunNativeApp>[0]>["modules"];
    };

    const modules = mod.createCompiledModules();
    const nativeApp = createBunNativeApp({ modules });
    const elysiaApp = createElysiaApp({
      modules: modules as unknown as NonNullable<Parameters<typeof createElysiaApp>[0]>["modules"],
    });

    // 1. Valid request: headers coercion, cookie decoding, Tuple+Record validation, and response normalize stripping undeclared secret
    const buildValidReq = () =>
      new Request("http://localhost/items/itm-42", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "X-Client-Version": "7",
          cookie: "other=1; session_tier=enterprise",
        },
        body: JSON.stringify({
          title: "SupaCloud Edge",
          tags: ["v1", 5],
          attributes: { region: "ap-northeast-1", runtime: "bun" },
        }),
      });

    const [nativeValidRes, elysiaValidRes] = await Promise.all([
      nativeApp.fetch(buildValidReq()),
      elysiaApp.handle(buildValidReq()),
    ]);
    expect(nativeValidRes.status).toBe(200);
    expect(elysiaValidRes.status).toBe(200);

    const nativeValidBody = await nativeValidRes.json();
    const elysiaValidBody = await elysiaValidRes.json();
    expect(nativeValidBody).toEqual({
      id: "itm-42",
      title: "SupaCloud Edge",
      version: 7,
      tier: "enterprise",
      tagSummary: "v1:5",
      attrCount: 2,
    });
    expect(elysiaValidBody).toEqual(nativeValidBody);
    expect("internalDatabaseSecret" in nativeValidBody).toBe(false);
    expect("internalDatabaseSecret" in elysiaValidBody).toBe(false);

    // 2. Invalid request body -> both hosts return 422 validation failure
    const buildInvalidReq = () =>
      new Request("http://localhost/items/itm-42", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-client-version": "7",
          cookie: "session_tier=enterprise",
        },
        body: JSON.stringify({
          title: "x",
          tags: ["v1", 5],
          attributes: {},
        }),
      });

    const [nativeInvalidRes, elysiaInvalidRes] = await Promise.all([
      nativeApp.fetch(buildInvalidReq()),
      elysiaApp.handle(buildInvalidReq()),
    ]);
    expect(nativeInvalidRes.status).toBe(422);
    expect(elysiaInvalidRes.status).toBe(422);

    // 3. Malformed JSON -> both hosts return 400 parse failure
    const buildMalformedReq = () =>
      new Request("http://localhost/items/itm-42", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-client-version": "7",
          cookie: "session_tier=enterprise",
        },
        body: "{broken-json",
      });

    const [nativeParseRes, elysiaParseRes] = await Promise.all([
      nativeApp.fetch(buildMalformedReq()),
      elysiaApp.handle(buildMalformedReq()),
    ]);
    expect(nativeParseRes.status).toBe(400);
    expect(elysiaParseRes.status).toBe(400);
  });

  test("runs under bun --disallow-code-generation-from-strings and compiles to --compile --bytecode --trim + Stage-2 derived binary", async () => {
    const runnerEntry = join(projectDir, "verify-runner.ts");
    const hostEntryPath = resolve(import.meta.dir, "index.ts");
    await writeFile(
      runnerEntry,
      `import { createApplication } from ${JSON.stringify(hostEntryPath)};
import { createCompiledModules } from "./generated/application.ts";

const app = createApplication({ modules: createCompiledModules() });
const res = await app.fetch(
  new Request("http://localhost/items/aot-99", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "X-Client-Version": "15",
      cookie: "session_tier=bytecode_ftl",
    },
    body: JSON.stringify({
      title: "Zero Eval Proof",
      tags: ["jsc", 15],
      attributes: { mode: "bytecode" },
    }),
  }),
);
const payload = await res.json();
console.log(JSON.stringify({ status: res.status, payload }));
`,
    );

    // 1. Subprocess with V8/JSC runtime codegen disabled (--disallow-code-generation-from-strings)
    const strictProc = Bun.spawn(
      [process.execPath, "--disallow-code-generation-from-strings", runnerEntry],
      { cwd: projectDir, stdout: "pipe", stderr: "pipe" },
    );
    const [strictCode, strictOut, strictErr] = await Promise.all([
      strictProc.exited,
      new Response(strictProc.stdout).text(),
      new Response(strictProc.stderr).text(),
    ]);
    expect(strictCode, strictErr).toBe(0);
    expect(JSON.parse(strictOut.trim())).toEqual({
      status: 200,
      payload: {
        id: "aot-99",
        title: "Zero Eval Proof",
        version: 15,
        tier: "bytecode_ftl",
        tagSummary: "jsc:15",
        attrCount: 1,
      },
    });

    // 2. Default standalone binary (--compile --bytecode --trim --format=esm)
    const binaryPath = join(projectDir, "dist-bin/parity-app");
    const standalone = await compileStandaloneBunBinary({
      entrypoint: runnerEntry,
      outfile: binaryPath,
      cwd: projectDir,
    });
    expect(standalone.mode).toBe("bytecode");
    expect(standalone.args).toContain("--bytecode");
    expect(standalone.args).toContain("--trim");
    expect(standalone.args).toContain("--format=esm");

    const binProc = Bun.spawn([binaryPath], {
      cwd: tmpdir(),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [binCode, binOut, binErr] = await Promise.all([
      binProc.exited,
      new Response(binProc.stdout).text(),
      new Response(binProc.stderr).text(),
    ]);
    expect(binCode, binErr).toBe(0);
    expect(JSON.parse(binOut.trim())).toEqual({
      status: 200,
      payload: {
        id: "aot-99",
        title: "Zero Eval Proof",
        version: 15,
        tier: "bytecode_ftl",
        tagSummary: "jsc:15",
        attrCount: 1,
      },
    });

    // 3. Stage-1 self-contained bundle -> Stage-2 isolated sandbox derived binary
    const bundleResult = await Bun.build({
      entrypoints: [runnerEntry],
      target: "bun",
      format: "esm",
      minify: false,
    });
    expect(bundleResult.success).toBe(true);
    const stage1BundlePath = join(projectDir, "stage1-bundle.js");
    const stage1Bytes = Buffer.from(await bundleResult.outputs[0]!.arrayBuffer());
    await writeFile(stage1BundlePath, stage1Bytes);
    const expectedSha256 = createHash("sha256").update(stage1Bytes).digest("hex");

    const derivedOutfile = join(projectDir, "dist-derived/stage2-app");
    const derived = await compileDerivedDeliveryBinary({
      bundlePath: stage1BundlePath,
      expectedSha256,
      outfile: derivedOutfile,
      disallowElysiaAdapter: true,
    });
    expect(derived.mode).toBe("bytecode");
    expect(derived.sandboxed).toBe(true);
    expect(derived.sourceBundleSha256).toBe(expectedSha256);
    expect(createHash("sha256").update(await readFile(stage1BundlePath)).digest("hex")).toBe(
      expectedSha256,
    );

    const derivedProc = Bun.spawn([derivedOutfile], {
      cwd: tmpdir(),
      env: { PATH: "/usr/bin:/bin" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [dCode, dOut, dErr] = await Promise.all([
      derivedProc.exited,
      new Response(derivedProc.stdout).text(),
      new Response(derivedProc.stderr).text(),
    ]);
    expect(dCode, dErr).toBe(0);
    expect(JSON.parse(dOut.trim())).toEqual({
      status: 200,
      payload: {
        id: "aot-99",
        title: "Zero Eval Proof",
        version: 15,
        tier: "bytecode_ftl",
        tagSummary: "jsc:15",
        attrCount: 1,
      },
    });
  }, 60_000);
});
