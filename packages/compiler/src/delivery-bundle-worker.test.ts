import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundleDeliveryTargetInProcess } from "./delivery-bundle";

const worker = join(import.meta.dir, "delivery-bundle-worker.ts");

test("worker rejects invalid protocol input without echoing it", async () => {
  const child = Bun.spawn([process.execPath, "--no-env-file", worker], {
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  child.stdin.write(JSON.stringify({ secret: "PRIVATE_INVALID_BUNDLE_INPUT" }));
  child.stdin.end();
  const [status, stdout, stderr] = await Promise.all([
    child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
  ]);
  expect(status).toBe(1);
  expect(JSON.parse(stdout)).toEqual({ ok: false });
  expect(stderr).toBe("");
  expect(stdout).not.toContain("PRIVATE_INVALID_BUNDLE_INPUT");
});

test("isolated bundle children are reaped on cancellation and caller termination", async () => {
  const project = await mkdtemp(join(tmpdir(), "bundle-cancellation-"));
  try {
    for (const signal of ["SIGINT", "SIGTERM", "SIGKILL"] as const) {
      const script = `import {bundleDeliveryTarget} from ${JSON.stringify(join(import.meta.dir, "delivery-bundle.ts"))};
        const spawn = Bun.spawn;
        Bun.spawn = (...args) => {
          const child = spawn(...args);
          queueMicrotask(() => console.log(JSON.stringify({pid: child.pid})));
          return child;
        };
        try {
          await bundleDeliveryTarget("api", "export const value = 1;", ${JSON.stringify(project)}, ${JSON.stringify(project)}, {version: 1});
        } catch {
          console.log("interrupted");
          process.exitCode = 2;
        }`;
      const parent = Bun.spawn([process.execPath, "--no-env-file", "-e", script], {
        cwd: project, stdout: "pipe", stderr: "pipe",
      });
      const errors = new Response(parent.stderr).text();
      const reader = parent.stdout.getReader();
      const timeout = setTimeout(() => parent.kill("SIGKILL"), 10_000);
      let workerPid: number | undefined;
      const alive = () => {
        if (workerPid === undefined) return false;
        try { process.kill(workerPid, 0); return true; } catch { return false; }
      };
      try {
        let output = "";
        while (!output.includes("\n")) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("Caller exited before spawning bundle worker");
          output += new TextDecoder().decode(chunk.value);
        }
        workerPid = JSON.parse(output.split("\n")[0]!).pid;
        expect(Number.isSafeInteger(workerPid)).toBe(true);
        expect(alive()).toBe(true);
        parent.kill(signal);
        const status = await parent.exited;
        expect(status).not.toBe(0);
        if (signal !== "SIGKILL") expect(status).toBe(2);
        const deadline = Date.now() + 5_000;
        while (alive() && Date.now() < deadline) await Bun.sleep(25);
        expect(alive()).toBe(false);
        expect(await errors).toBe("");
      } finally {
        clearTimeout(timeout);
        reader.releaseLock();
        if (parent.exitCode === null) { parent.kill("SIGKILL"); await parent.exited; }
        if (alive() && workerPid !== undefined) process.kill(workerPid, "SIGKILL");
        await errors;
      }
    }
  } finally { await rm(project, { recursive: true, force: true }); }
}, 30_000);

test("delivery bundle enforces disallowEval by default even on legacy @supacloud/elysia comments and stamps explicit opt-out metadata", async () => {
  const project = await mkdtemp(join(tmpdir(), "delivery-zero-eval-"));
  try {
    const cleanCode = `export default { fetch() { return new Response("ok"); } };\n`;
    const cleanBundle = await bundleDeliveryTargetInProcess("http", cleanCode, project, project, { version: 1 });
    expect(cleanBundle.files.has("bundle/index.js")).toBe(true);
    expect(cleanBundle.files.has("bundle/legacy-eval-opt-out.json")).toBe(false);

    // Even if code mentions @supacloud/elysia, runtime eval / new Function must fail closed by default.
    const evalCode = `// @supacloud/elysia legacy marker\nconst dyn = new Function("a", "return a + 1");\nexport default { fetch() { return new Response(String(dyn(1))); } };\n`;
    await expect(
      bundleDeliveryTargetInProcess("http", evalCode, project, project, { version: 1 }),
    ).rejects.toThrow(/new Function/);

    // Explicit legacyAllowRuntimeEval opt-out is required and recorded into bundle metadata.
    const optedOut = await bundleDeliveryTargetInProcess("http", evalCode, project, project, {
      version: 1,
      build: { legacyAllowRuntimeEval: true },
    });
    expect(optedOut.files.has("bundle/legacy-eval-opt-out.json")).toBe(true);
    const metadata = JSON.parse(
      new TextDecoder().decode(optedOut.files.get("bundle/legacy-eval-opt-out.json")!),
    ) as { zeroEvalVerified: boolean; legacyAllowRuntimeEval: boolean };
    expect(metadata).toEqual({ zeroEvalVerified: false, legacyAllowRuntimeEval: true });
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});

test("delivery bundle rejects embedded build-host node_modules paths and non-portable libpg-query wasm loaders", async () => {
  const project = await mkdtemp(join(tmpdir(), "delivery-portable-check-"));
  try {
    const parserCode = `const wasmFile = "libpg-query.wasm";\nexport default { fetch() { return new Response(wasmFile); } };\n`;
    await expect(
      bundleDeliveryTargetInProcess("http", parserCode, project, project, { version: 1 }),
    ).rejects.toThrow(/non-portable SQL parser asset reference/);

    const modDir = join(project, "node_modules", "leaky-cjs");
    await Bun.write(
      join(modDir, "package.json"),
      JSON.stringify({ name: "leaky-cjs", version: "1.0.0", main: "index.cjs" }),
    );
    await Bun.write(
      join(modDir, "index.cjs"),
      `module.exports = { assetDir: __dirname };\n`,
    );
    const leakyCode = `import leaky from "leaky-cjs";\nconst quoteRegex = /'/;\nconst urlRegex = /https?:\\/\\//;\nexport default { fetch() { return new Response(String(quoteRegex.test(leaky.assetDir)) + String(urlRegex.test(leaky.assetDir)) + leaky.assetDir); } };\n`;
    await expect(
      bundleDeliveryTargetInProcess("http", leakyCode, project, project, { version: 1 }),
    ).rejects.toThrow(/non-portable build-host node_modules path/);

    // Comments emitted when minify is disabled must not trigger false positives on clean code.
    const cleanModDir = join(project, "node_modules", "clean-esm");
    await Bun.write(
      join(cleanModDir, "package.json"),
      JSON.stringify({ name: "clean-esm", version: "1.0.0", type: "module", main: "index.js" }),
    );
    await Bun.write(
      join(cleanModDir, "index.js"),
      `export const greeting = "hello-portable";\n`,
    );
    const cleanCode = `import { greeting } from "clean-esm";\nexport default { fetch() { return new Response(greeting); } };\n`;
    const cleanBundle = await bundleDeliveryTargetInProcess("http", cleanCode, project, project, {
      version: 1,
      build: { minify: false },
    });
    expect(cleanBundle.files.has("bundle/index.js")).toBe(true);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});
test("pureAot delivery builds emit deterministic type-preserving bundle/index.aot.ts for decorated modules and derive Stage-2 l3-native-aot binaries", async () => {
  const { buildDeliveryProject } = await import("./delivery-build");
  const { compileDerivedDeliveryBinary } = await import("./standalone-binary");
  const { GOOD_PROJECT_FILES } = await import("./fixtures/good-project");
  const { writeFixtureProject, requireValue } = await import("./fixtures/helpers");
  const { readFile } = await import("node:fs/promises");

  const project = await mkdtemp(join(tmpdir(), "delivery-pure-aot-ts-"));
  try {
    await writeFixtureProject(project, {
      ...GOOD_PROJECT_FILES,
      "tsconfig.json": GOOD_PROJECT_FILES["tsconfig.json"].replace('"strict": true', '"strict": true, "rootDir": "src"'),
      "src/runtime.ts": GOOD_PROJECT_FILES["src/runtime.ts"].replaceAll("() => {}", "(..._args: unknown[]) => {}"),
    });
    const commandCapabilities = { permission: true, audit: true, transaction: true, idempotency: true };

    // 1. Default balanced build omits bundle/index.aot.ts (zero overhead)
    const balanced = await buildDeliveryProject(
      {
        rootDir: project,
        outDir: join(project, "generated-balanced"),
        strict: false,
        aotProfile: "balanced",
        commandCapabilities,
        generateClient: false,
        generatePermissions: false,
      },
      { version: 1 },
    );
    if (!balanced.ok) throw new Error(JSON.stringify(balanced.diagnostics));
    const balancedObj = requireValue(balanced.manifest.objects[0]);
    expect(balancedObj.entrypoint).toBe("bundle/index.js");
    expect(balancedObj.files.some((f) => f.path === "bundle/index.aot.ts")).toBe(false);
    const balancedAotMeta = JSON.parse(
      await readFile(
        join(project, "generated-balanced/delivery/objects", balancedObj.objectId, "bundle/aot.json"),
        "utf8",
      ),
    ) as { schemaVersion: number; hostTarget: string; aotProfile: string; pureAot: boolean; pureAotCompatible: boolean; aotFallbackCount: number; hasAotTsEntrypoint: boolean };
    expect(balancedAotMeta).toEqual({
      schemaVersion: 1,
      hostTarget: "bun-native",
      aotProfile: "balanced",
      pureAot: false,
      pureAotCompatible: true,
      aotFallbackCount: 0,
      hasAotTsEntrypoint: false,
    });

    // 2. Strict / pureAot build emits deterministic bundle/index.aot.ts while keeping entrypoint === "bundle/index.js"
    const strictFirst = await buildDeliveryProject(
      {
        rootDir: project,
        outDir: join(project, "generated-strict"),
        strict: false,
        aotProfile: "strict",
        commandCapabilities,
        generateClient: false,
        generatePermissions: false,
      },
      { version: 1 },
    );
    if (!strictFirst.ok) throw new Error(JSON.stringify(strictFirst.diagnostics));
    const strictObj = requireValue(strictFirst.manifest.objects[0]);
    expect(strictObj.entrypoint).toBe("bundle/index.js");
    const aotTsEntry = strictObj.files.find((f) => f.path === "bundle/index.aot.ts");
    expect(aotTsEntry).toBeDefined();
    const strictAotMeta = JSON.parse(
      await readFile(
        join(project, "generated-strict/delivery/objects", strictObj.objectId, "bundle/aot.json"),
        "utf8",
      ),
    ) as { schemaVersion: number; hostTarget: string; aotProfile: string; pureAot: boolean; pureAotCompatible: boolean; aotFallbackCount: number; hasAotTsEntrypoint: boolean };
    expect(strictAotMeta).toEqual({
      schemaVersion: 1,
      hostTarget: "bun-native",
      aotProfile: "strict",
      pureAot: true,
      pureAotCompatible: true,
      aotFallbackCount: 0,
      hasAotTsEntrypoint: true,
    });
    const aotTsDiskPath = join(
      project,
      "generated-strict/delivery/objects",
      strictObj.objectId,
      "bundle/index.aot.ts",
    );
    const aotTsSource = await readFile(aotTsDiskPath, "utf8");
    // Verify TypeScript type annotations survived inside bundle/index.aot.ts without explicit any in prelude!
    expect(aotTsSource).toContain("CompiledApplicationModule[]");
    expect(aotTsSource).not.toContain("desc?: PropertyDescriptor | null): any;");

    // 3. Rebuilding unchanged sources preserves exact objectId and unchangedTargets determinism
    const strictSecond = await buildDeliveryProject(
      {
        rootDir: project,
        outDir: join(project, "generated-strict"),
        strict: false,
        aotProfile: "strict",
        commandCapabilities,
        generateClient: false,
        generatePermissions: false,
      },
      { version: 1 },
    );
    if (!strictSecond.ok) throw new Error(JSON.stringify(strictSecond.diagnostics));
    expect(strictSecond.unchangedTargets).toEqual(["api"]);
    expect(requireValue(strictSecond.manifest.objects[0]).objectId).toBe(strictObj.objectId);

    // 4. Stage-2 l3-native-aot sandboxed derivation compiles bundle/index.aot.ts cleanly
    const derivedBinPath = join(project, "derived-l3-bin");
    const derived = await compileDerivedDeliveryBinary({
      bundlePath: aotTsDiskPath,
      expectedSha256: aotTsEntry!.sha256,
      outfile: derivedBinPath,
      objectId: strictObj.objectId,
      tier: "l3-native-aot",
    });
    expect(derived.mode).toBe("aot");
    expect(derived.pureAot).toBe(true);
    expect(derived.args.some((arg) => arg.endsWith("index.aot.ts"))).toBe(true);
    expect(derived.bytes).toBeGreaterThan(0);
  } finally {
    await rm(project, { recursive: true, force: true });
  }
}, 120_000);

test("pureAot delivery bundle preserves custom class decorator replacement constructors", async () => {
  const { writeFile } = await import("node:fs/promises");
  const { pathToFileURL } = await import("node:url");
  const project = await mkdtemp(join(tmpdir(), "delivery-custom-decorator-"));
  try {
    const code = [
      "class ServiceBase { readonly replaced: boolean = false; }",
      "function ReplaceCtor(Base: typeof ServiceBase): typeof ServiceBase {",
      "  return class extends Base { override readonly replaced = true; };",
      "}",
      "@ReplaceCtor",
      "class Service extends ServiceBase {}",
      "export default { fetch() { return new Response(String(new Service().replaced)); } };",
    ].join("\n");
    const bundled = await bundleDeliveryTargetInProcess(
      "api",
      code,
      project,
      project,
      { version: 1 },
      { pureAot: true },
    );
    const jsBytes = bundled.files.get("bundle/index.js");
    expect(jsBytes).toBeDefined();
    const outMjs = join(project, "run-bundle.mjs");
    await writeFile(outMjs, jsBytes!);
    const mod = (await import(pathToFileURL(outMjs).href)) as {
      default: { fetch(): Response };
    };
    expect(await mod.default.fetch().text()).toBe("true");
    // Preserving unknown class decorators prevents silently rewriting them into void calls
    // that drop replacement constructors; Bun 1.5 --dts rejects constructor-reassigning
    // class decorators with TS2629, so tryEmitPureAotTsBundle safely omits .aot.ts.
    expect(bundled.files.get("bundle/index.aot.ts")).toBeUndefined();
  } finally {
    await rm(project, { recursive: true, force: true });
  }
});
