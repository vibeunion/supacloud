import { describe, expect, test } from "bun:test";
import packageMetadata from "./package.json";
import { edgeRuntimeVersionOutput, parseEdgeRuntimeCli } from "./cli";

describe("edge runtime CLI", () => {
  test("starts the service only when no command-line arguments are present", () => {
    expect(parseEdgeRuntimeCli([])).toEqual({ kind: "serve" });
  });

  test("reports the package version without selecting the server command", () => {
    expect(parseEdgeRuntimeCli(["--version"])).toEqual({
      kind: "version",
      output: `supacloud-edge-runtime ${packageMetadata.version}`,
    });
    expect(edgeRuntimeVersionOutput()).toContain(packageMetadata.version);
  });

  test("rejects unknown and mixed arguments", () => {
    expect(parseEdgeRuntimeCli(["--unknown"])).toEqual({
      kind: "error",
      message: "Unknown argument: --unknown",
    });
    expect(parseEdgeRuntimeCli(["--version", "--unknown"]).kind).toBe("error");
  });

  test("static CLI entrypoint runs --version without server startup side effects and passes zero-eval / zero-dynamic-import bundle verification", async () => {
    const { existsSync } = await import("node:fs");
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "edge-cli-zero-eval-"));
    try {
      const uncreatedBase = join(dir, "never-created-functions-base");
      const cliPath = join(import.meta.dir, "cli.ts");
      const child = Bun.spawn([process.execPath, "--no-env-file", cliPath, "--version"], {
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH ?? "",
          HOME: process.env.HOME ?? dir,
          TMPDIR: dir,
          EDGE_FUNCTIONS_BASE_DIR: uncreatedBase,
          EDGE_FUNCTIONS_DIR: join(uncreatedBase, "tenants"),
          EDGE_INTERNAL_TOKEN: "test-internal-token-with-sufficient-entropy-12345",
        },
      });
      const [exitCode, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(exitCode).toBe(0);
      expect(stdout.trim()).toBe(`supacloud-edge-runtime ${packageMetadata.version}`);
      expect(stderr).toBe("");
      expect(existsSync(uncreatedBase)).toBe(false);

      // Bundle cli.ts + server.ts HTTP router control plane and verify with compiler zero-eval verifier
      const { verifySelfContainedZeroEvalBundle } = await import("../compiler/src/zero-eval-bundle");
      const built = await Bun.build({
        entrypoints: [cliPath],
        target: "bun",
        format: "esm",
        minify: false,
        plugins: [{
          name: "typebox-zero-eval-evaluate",
          setup(build) {
            build.onLoad({ filter: /\/node_modules\/typebox\/build\/system\/environment\/evaluate\.mjs$/u }, async (args) => {
              const source = await Bun.file(args.path).text();
              const patched = source.replaceAll(
                "return new (globalThis.Function)(...args);",
                'throw new Error("TypeBox dynamic Evaluate disabled under zero-eval policy");',
              );
              return { contents: patched, loader: "js" };
            });
          },
        }],
      });
      expect(built.success).toBe(true);
      const jsText = await built.outputs[0]!.text();
      const verified = verifySelfContainedZeroEvalBundle(jsText, {
        label: "supacloud-edge-runtime-cli",
        requireSelfContained: true,
        disallowEval: true,
        disallowDynamicImport: true,
        disallowNativeAddons: true,
        disallowElysiaAdapter: true,
      });
      expect(verified.runtimeImports.includes("bun:ffi")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
