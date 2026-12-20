/**
 * Standalone Bun 1.5+ native AOT (`--compile --aot --trim`) and bytecode
 * (`--compile --bytecode --trim --format=esm`) single-file binary builder for
 * `@supacloud/compiler` and `@supacloud/elysia/bun-native`.
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";

export type StandaloneBunCompileMode = "aot" | "bytecode";

export interface StandaloneBunBinaryOptions {
  /** Absolute or project-relative TypeScript/JavaScript entrypoint path. */
  readonly entrypoint: string;
  /** Output executable path. */
  readonly outfile: string;
  /** Working directory for `bun build` package resolution (defaults to `process.cwd()`). */
  readonly cwd?: string;
  /** Native machine-code AOT (`--aot`, default) or JSC precompiled bytecode (`--bytecode`). */
  readonly mode?: StandaloneBunCompileMode;
  /** Enable dead-code and unused runtime symbol trimming (`--trim`, default: `true`). */
  readonly trim?: boolean;
  /** Enable bundle minification (`--minify`, default: `true`). */
  readonly minify?: boolean;
  /** Optional cross-compilation target (for example `"bun-linux-x64"` or `"bun-darwin-arm64"`). */
  readonly target?: string;
  /** Optional compile-time constant replacements (`--define KEY=VALUE`). */
  readonly define?: Readonly<Record<string, string>>;
  /** Optional `bun` executable path (defaults to `process.execPath`). */
  readonly bunExecutable?: string;
}

export interface StandaloneBunBinaryArtifact {
  readonly outfile: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly mode: StandaloneBunCompileMode;
  readonly args: readonly string[];
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * Compile a compiled SupaCloud `bun-native` entrypoint into a self-contained
 * single-file native executable via `bun build --compile`.
 */
export async function compileStandaloneBunBinary(
  options: StandaloneBunBinaryOptions,
): Promise<StandaloneBunBinaryArtifact> {
  const cwd: string = options.cwd ? resolve(options.cwd) : process.cwd();
  const entrypoint: string = resolve(cwd, options.entrypoint);
  const outfile: string = resolve(cwd, options.outfile);
  const mode: StandaloneBunCompileMode = options.mode ?? "aot";
  const bunBin: string = options.bunExecutable ?? process.execPath;

  const args: string[] = [
    "build",
    entrypoint,
    "--compile",
    mode === "aot" ? "--aot" : "--bytecode",
    ...(mode === "bytecode" ? ["--format=esm"] : []),
    ...(options.trim !== false ? ["--trim"] : []),
    ...(options.minify !== false ? ["--minify"] : []),
    ...(options.target ? [`--target=${options.target}`] : []),
  ];

  for (const [key, value] of Object.entries(options.define ?? {})) {
    args.push("--define", `${key}=${value}`);
  }
  args.push("--outfile", outfile);

  const environment: Record<string, string> = {};
  for (const envKey of ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SystemRoot", "BUN_INSTALL"]) {
    const val = process.env[envKey];
    if (val !== undefined) environment[envKey] = val;
  }

  const child = Bun.spawn([bunBin, ...args], {
    cwd,
    env: environment,
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);

  if (exitCode !== 0) {
    throw new Error(
      `Standalone Bun ${mode.toUpperCase()} binary compilation failed (exit ${String(exitCode)}):\n${stderr || stdout}`,
    );
  }

  const fileStat = await stat(outfile);
  const content = await readFile(outfile);
  const sha256 = createHash("sha256").update(content).digest("hex");

  return {
    outfile,
    bytes: fileStat.size,
    sha256,
    mode,
    args,
    stdout,
    stderr,
  };
}
