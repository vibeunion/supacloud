/**
 * Standalone Bun 1.5+ precompiled JSC bytecode (`--compile --bytecode --trim --format=esm`,
 * default long-lived HTTP / PGMQ Worker profile preserving FTL JIT) and opt-in native AOT
 * (`--compile --aot --trim`) single-file binary builder, plus hardened Stage-2 sandboxed
 * derived binary compilation and runtime ABI / toolchain attestation.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { builtinModules } from "node:module";
import { arch as hostArch, platform as hostPlatform, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { BunPlugin } from "bun";
import * as ts from "@supacloud/db/typescript";
import {
  assertPortableBundle,
  verifySelfContainedZeroEvalBundle,
  type ZeroEvalBundleVerificationError,
} from "./zero-eval-bundle";

export type StandaloneBunCompileMode = "bytecode" | "aot";

/** Platform-controlled Stage-2 derived binary execution tiers (pure `bun-native`, zero Elysia). */
export type AotDeliveryTier = "l1-balanced" | "l2-strict" | "l3-native-aot";

export interface AotDeliveryTierDefaults {
  readonly tier: AotDeliveryTier;
  readonly mode: StandaloneBunCompileMode;
  readonly pureAot: boolean;
  readonly disallowElysiaAdapter: true;
  readonly verifyZeroEval: true;
}

export const AOT_DELIVERY_TIERS: Readonly<Record<AotDeliveryTier, AotDeliveryTierDefaults>> = Object.freeze({
  "l1-balanced": Object.freeze({
    tier: "l1-balanced",
    mode: "bytecode",
    pureAot: false,
    disallowElysiaAdapter: true,
    verifyZeroEval: true,
  }),
  "l2-strict": Object.freeze({
    tier: "l2-strict",
    mode: "bytecode",
    pureAot: true,
    disallowElysiaAdapter: true,
    verifyZeroEval: true,
  }),
  "l3-native-aot": Object.freeze({
    tier: "l3-native-aot",
    mode: "aot",
    pureAot: true,
    disallowElysiaAdapter: true,
    verifyZeroEval: true,
  }),
});

export function resolveAotDeliveryTier(tier: AotDeliveryTier): AotDeliveryTierDefaults {
  if (tier !== "l1-balanced" && tier !== "l2-strict" && tier !== "l3-native-aot") {
    throw new Error(`Unsupported AotDeliveryTier: ${String(tier)}. Expected "l1-balanced" | "l2-strict" | "l3-native-aot".`);
  }
  return { ...AOT_DELIVERY_TIERS[tier] };
}

export type BunRuntimeLibc = "glibc" | "musl" | "darwin" | "win32" | "unknown";

export type StandaloneBunBinaryErrorCode =
  | "AOT_CROSS_COMPILE_UNSUPPORTED"
  | "ABI_MISMATCH"
  | "TOOLCHAIN_VERSION_MISMATCH"
  | "TOOLCHAIN_PROBE_FAILED"
  | "BUNDLE_DIGEST_MISMATCH"
  | "BUNDLE_ZERO_EVAL_REJECTED"
  | "STAGE2_COMPILE_TIMEOUT"
  | "STAGE2_COMPILE_FAILED"
  | "STAGE2_OUTPUT_LIMIT_EXCEEDED";

export class StandaloneBunBinaryError extends Error {
  readonly code: StandaloneBunBinaryErrorCode;

  constructor(code: StandaloneBunBinaryErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "StandaloneBunBinaryError";
    this.code = code;
  }
}

export interface BunRuntimeAbiDescriptor {
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly libc: BunRuntimeLibc;
  readonly cpuBaseline?: string;
}

export interface BunToolchainAttestation extends BunRuntimeAbiDescriptor {
  readonly bunExecutable: string;
  readonly bunVersion: string;
  readonly bunRevision: string;
}

export interface StandaloneBunBinaryOptions {
  /** Absolute or project-relative TypeScript/JavaScript entrypoint path. */
  readonly entrypoint: string;
  /** Output executable path. */
  readonly outfile: string;
  /** Working directory for `bun build` package resolution (defaults to `process.cwd()`). */
  readonly cwd?: string;
  /**
   * Optional platform-governed execution tier (`"l1-balanced"` | `"l2-strict"` | `"l3-native-aot"`).
   * Locks pure `bun-native` zero-eval & zero-Elysia invariants and selects `mode` + `pureAot`.
   */
  readonly tier?: AotDeliveryTier;
  /**
   * Compilation profile:
   * - `"bytecode"` (default): `--compile --bytecode --trim --format=esm` (JSC bytecode + runtime FTL JIT, supports `--target` cross-compilation).
   * - `"aot"` (opt-in): `--compile --aot --trim` (same-ABI native compilation only; cannot cross-compile via `--target`).
   */
  readonly mode?: StandaloneBunCompileMode;
  /** Enable dead-code and unused runtime symbol trimming (`--trim`, default: `true`). */
  readonly trim?: boolean;
  /** Enable bundle minification (`--minify`, default: `true`). */
  readonly minify?: boolean;
  /** Optional cross-compilation target (for example `"bun-linux-x64"` or `"bun-darwin-arm64"`; supported only in `"bytecode"` mode). */
  readonly target?: string;
  /** Optional compile-time constant replacements (`--define KEY=VALUE`). */
  readonly define?: Readonly<Record<string, string>>;
  /**
   * Inject `--define __SUPACLOUD_PURE_AOT__=true` so `@supacloud/host` dead-code-eliminates
   * runtime TypeBox `Value.Check` / `Value.Clean` fallback branches (default: `false`).
   */
  readonly pureAot?: boolean;
  /**
   * Optional profile-guided bytecode layout order file(s) (`--bytecode-order=<file>[,<file>...]`)
   * recorded by running a `--bytecode` executable with `BUN_BYTECODE_ORDER_OUT`.
   * Supported when `mode` is `"bytecode"`.
   */
  readonly bytecodeOrder?: string | readonly string[];
  /**
   * Optional profile-guided native code layout order file(s) (`--aot-order=<file>[,<file>...]`)
   * recorded by running an `--aot --aot-record-order` executable with `BUN_AOT_ORDER_OUT`.
   * Supported when `mode` is `"aot"`.
   */
  readonly aotOrder?: string | readonly string[];
  /**
   * When `mode === "aot"`, emit an instrumented executable (`--aot-record-order`) that writes
   * a layout order file when `BUN_AOT_ORDER_OUT` is set at runtime (default: `false`).
   */
  readonly aotRecordOrder?: boolean;
  /** Optional `bun` executable path (defaults to `process.execPath`). */
  readonly bunExecutable?: string;
  /**
   * Pre-verify that the entrypoint (or temporary bundle) is 100% zero-eval before
   * compiling into a standalone binary (defaults to `true` when `mode === "aot"`, `false` otherwise unless enabled).
   */
  readonly verifyZeroEval?: boolean;
}

export interface StandaloneBunBinaryArtifact {
  readonly outfile: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly mode: StandaloneBunCompileMode;
  readonly tier?: AotDeliveryTier;
  readonly pureAot: boolean;
  readonly args: readonly string[];
  readonly stdout: string;
  readonly stderr: string;
}

export interface Stage1AotBundleOptions {
  /** Absolute or project-relative TypeScript/JavaScript entrypoint path. */
  readonly entrypoint: string;
  /** Output directory where `index.js` and (when type-clean) `index.aot.ts` are written. */
  readonly outdir: string;
  /** Working directory for `bun build` package resolution (defaults to `process.cwd()`). */
  readonly cwd?: string;
  /** Enable minification for `index.js` (default: `true`). */
  readonly minify?: boolean;
  /** Inject `--define __SUPACLOUD_PURE_AOT__=true` (default: `false`). */
  readonly pureAot?: boolean;
  /** Optional compile-time constant replacements (`--define KEY=VALUE`). */
  readonly define?: Readonly<Record<string, string>>;
  /** Require zero `ElysiaAdapter` in emitted bundles (default: `true`). */
  readonly disallowElysiaAdapter?: boolean;
  /** Optional `bun` executable path (defaults to `process.execPath`). */
  readonly bunExecutable?: string;
}

export interface Stage1AotBundleArtifact {
  readonly jsPath: string;
  readonly jsBytes: number;
  readonly jsSha256: string;
  readonly aotTsPath?: string;
  readonly aotTsBytes?: number;
  readonly aotTsSha256?: string;
  readonly runtimeImports: readonly string[];
}

export interface Stage2DerivedBinaryOptions {
  /**
   * Path to the immutable Stage-1 verified `bundle/index.js` or type-preserving
   * `bundle/index.aot.ts` artifact (never mutated or deleted).
   */
  readonly bundlePath: string;
  /** Required expected SHA-256 hex digest from the Stage-1 `DeliveryObject` manifest. */
  readonly expectedSha256: string;
  /** Destination path for the derived standalone executable. */
  readonly outfile: string;
  /** Optional Stage-1 `DeliveryObject` identifier recorded onto the attestation metadata. */
  readonly objectId?: string;
  /** Optional platform-governed execution tier (`"l1-balanced"` | `"l2-strict"` | `"l3-native-aot"`). */
  readonly tier?: AotDeliveryTier;
  /** Compilation profile (`"bytecode"` default preserving JSC FTL JIT; `"aot"` opt-in). */
  readonly mode?: StandaloneBunCompileMode;
  /** Enable `--trim` dead-code trimming (default: `true`). */
  readonly trim?: boolean;
  /** Enable `--minify` (default: `true`). */
  readonly minify?: boolean;
  /** Inject `--define __SUPACLOUD_PURE_AOT__=true` to strip runtime TypeBox fallback code (default: `false`). */
  readonly pureAot?: boolean;
  /**
   * Optional profile-guided bytecode layout order file(s) (`--bytecode-order`) staged safely
   * into the isolated Stage-2 sandbox when `mode === "bytecode"`.
   */
  readonly bytecodeOrder?: string | readonly string[];
  /**
   * Optional profile-guided native code layout order file(s) (`--aot-order`) staged safely
   * into the isolated Stage-2 sandbox when `mode === "aot"`.
   */
  readonly aotOrder?: string | readonly string[];
  /**
   * When `mode === "aot"`, emit an instrumented executable (`--aot-record-order`) for PGO
   * order recording via `BUN_AOT_ORDER_OUT` (default: `false`).
   */
  readonly aotRecordOrder?: boolean;
  /** Require zero `ElysiaAdapter` in the Stage-1 bundle (default: `true`). */
  readonly disallowElysiaAdapter?: boolean;
  /** Optional `bun` executable path (defaults to `process.execPath`). */
  readonly bunExecutable?: string;
  /** Optional pinned Bun semver version required on the target node (for example `"1.5.0"`). */
  readonly expectedBunVersion?: string;
  /** Optional pinned Bun revision prefix required on the target node (for example `"9749a871a"`). */
  readonly expectedBunRevision?: string;
  /**
   * Expected destination runtime ABI (OS / arch / `glibc` vs `musl` libc).
   * Prevents compiling a `glibc` host binary and dropping it into a `musl` container or mismatched arch.
   */
  readonly expectedRuntimeAbi?: BunRuntimeAbiDescriptor;
  /** Hard wall-clock timeout in milliseconds for the isolated Stage-2 compiler subprocess (default: `60_000`). */
  readonly timeoutMs?: number;
  /** Maximum permitted compiled executable size in bytes (default: `268_435_456` = 256 MiB). */
  readonly maxOutputBytes?: number;
}

export interface DerivedDeliveryBinaryArtifact {
  readonly outfile: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly mode: StandaloneBunCompileMode;
  readonly tier?: AotDeliveryTier;
  readonly pureAot: boolean;
  readonly objectId?: string;
  readonly sourceBundlePath: string;
  readonly sourceBundleSha256: string;
  readonly runtimeImports: readonly string[];
  readonly toolchain: BunToolchainAttestation;
  readonly sandboxed: true;
  readonly args: readonly string[];
}

/**
 * Detect the active host C runtime ABI (`darwin`, `win32`, `glibc`, or `musl`).
 */
export function detectHostLibc(platform: NodeJS.Platform = hostPlatform()): BunRuntimeLibc {
  if (platform === "darwin") return "darwin";
  if (platform === "win32") return "win32";
  if (platform !== "linux") return "unknown";

  try {
    const reportObj: unknown = typeof process.report?.getReport === "function"
      ? process.report.getReport()
      : undefined;
    if (typeof reportObj === "object" && reportObj !== null && "header" in reportObj) {
      const header = (reportObj as { header?: { glibcVersionRuntime?: unknown } }).header;
      if (typeof header?.glibcVersionRuntime === "string" && header.glibcVersionRuntime.length > 0) {
        return "glibc";
      }
    }
  } catch {
    // Fall back to /lib loader inspection below.
  }

  for (const dir of ["/lib", "/lib64", "/usr/lib"]) {
    try {
      if (!existsSync(dir)) continue;
      const entries = readdirSync(dir);
      if (entries.some((entry) => entry.startsWith("ld-musl-"))) return "musl";
      if (entries.some((entry) => entry.startsWith("ld-linux") || entry.startsWith("libc.so."))) {
        return "glibc";
      }
    } catch {
      // Ignore unreadable system directories.
    }
  }
  return "unknown";
}

export function detectHostRuntimeAbi(): BunRuntimeAbiDescriptor {
  const platform = hostPlatform();
  const arch = hostArch();
  return {
    platform,
    arch,
    libc: detectHostLibc(platform),
    cpuBaseline: arch === "x64" ? "x86_64-v3" : arch === "arm64" ? "armv8-a" : arch,
  };
}

function parseBunTargetDescriptor(target: string): BunRuntimeAbiDescriptor | undefined {
  const normalized = target.trim().toLowerCase();
  if (!normalized.startsWith("bun-")) return undefined;
  const parts = normalized.slice(4).split("-");
  const osPart = parts[0];
  const archPart = parts[1];
  if (!osPart || !archPart) return undefined;

  const platform: NodeJS.Platform | undefined =
    osPart === "linux" ? "linux"
      : osPart === "darwin" || osPart === "macos" ? "darwin"
        : osPart === "windows" || osPart === "win32" ? "win32"
          : undefined;
  if (!platform) return undefined;

  const arch = archPart === "aarch64" ? "arm64" : archPart;
  const hasMusl = parts.includes("musl");
  const hasBaseline = parts.includes("baseline");
  const libc: BunRuntimeLibc =
    platform === "darwin" ? "darwin"
      : platform === "win32" ? "win32"
        : hasMusl ? "musl" : "glibc";

  return {
    platform,
    arch,
    libc,
    cpuBaseline: hasBaseline ? `${arch}-baseline` : (arch === "x64" ? "x86_64-v3" : arch),
  };
}

/**
 * Probe and attest a controlled Bun toolchain binary without inheriting user/service secrets.
 */
export async function probeBunToolchainAbi(
  bunExecutable: string = process.execPath,
  hostAbi: BunRuntimeAbiDescriptor = detectHostRuntimeAbi(),
): Promise<BunToolchainAttestation> {
  const minimalEnv: Record<string, string> = {};
  if (process.env["PATH"]) minimalEnv["PATH"] = process.env["PATH"];
  if (process.env["SystemRoot"]) minimalEnv["SystemRoot"] = process.env["SystemRoot"];

  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([bunExecutable, "--revision"], {
      env: minimalEnv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    throw new StandaloneBunBinaryError(
      "TOOLCHAIN_PROBE_FAILED",
      `Failed to spawn Bun toolchain binary '${bunExecutable}': ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    child.kill("SIGKILL");
  }, 5_000);

  try {
    const stdoutPromise = typeof child.stdout === "number" || !child.stdout
      ? Promise.resolve("")
      : new Response(child.stdout).text();
    const stderrPromise = typeof child.stderr === "number" || !child.stderr
      ? Promise.resolve("")
      : new Response(child.stderr).text();
    const [stdout, stderr, exitCode] = await Promise.all([
      stdoutPromise,
      stderrPromise,
      child.exited,
    ]);
    if (timedOut || exitCode !== 0) {
      throw new StandaloneBunBinaryError(
        "TOOLCHAIN_PROBE_FAILED",
        `Bun toolchain probe '${bunExecutable} --revision' failed (exit ${String(exitCode)}): ${(stderr || stdout).trim()}`,
      );
    }
    const raw = stdout.trim();
    // Formats include `1.5.0+9749a871a` or `1.5.0 (9749a871a)` or plain `1.5.0`
    const match = /^([0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?)(?:\+([0-9a-fA-F]+)|\s+\(([0-9a-fA-F]+)\))?/u.exec(raw);
    const bunVersion = match?.[1] ?? raw;
    const bunRevision = match?.[2] ?? match?.[3] ?? "unknown";
    return {
      bunExecutable,
      bunVersion,
      bunRevision,
      ...hostAbi,
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Verify that the Stage-2 compiler node's Bun toolchain version/revision and OS/arch/libc ABI
 * match the target runtime environment (preventing `glibc` host -> `musl` container mismatches).
 */
export function assertCompatibleRuntimeAbi(
  toolchain: Pick<BunToolchainAttestation, "bunVersion" | "bunRevision" | "platform" | "arch" | "libc" | "cpuBaseline">,
  expected: {
    readonly runtimeAbi?: BunRuntimeAbiDescriptor;
    readonly bunVersion?: string;
    readonly bunRevision?: string;
  },
): void {
  if (expected.bunVersion !== undefined && toolchain.bunVersion !== expected.bunVersion) {
    throw new StandaloneBunBinaryError(
      "TOOLCHAIN_VERSION_MISMATCH",
      `Pinned Bun version mismatch: expected '${expected.bunVersion}', found '${toolchain.bunVersion}'.`,
    );
  }
  if (
    expected.bunRevision !== undefined
    && !toolchain.bunRevision.toLowerCase().startsWith(expected.bunRevision.toLowerCase())
  ) {
    throw new StandaloneBunBinaryError(
      "TOOLCHAIN_VERSION_MISMATCH",
      `Pinned Bun revision mismatch: expected '${expected.bunRevision}', found '${toolchain.bunRevision}'.`,
    );
  }
  const target = expected.runtimeAbi;
  if (!target) return;
  if (
    toolchain.platform !== target.platform
    || toolchain.arch !== target.arch
    || (target.libc !== "unknown" && toolchain.libc !== target.libc)
  ) {
    throw new StandaloneBunBinaryError(
      "ABI_MISMATCH",
      `Runtime ABI mismatch between Stage-2 compiler host (${toolchain.platform}/${toolchain.arch}/${toolchain.libc}) `
        + `and destination runtime (${target.platform}/${target.arch}/${target.libc}).`,
    );
  }
  if (
    target.cpuBaseline !== undefined
    && toolchain.cpuBaseline !== undefined
    && target.cpuBaseline !== toolchain.cpuBaseline
  ) {
    throw new StandaloneBunBinaryError(
      "ABI_MISMATCH",
      `CPU baseline mismatch between Stage-2 compiler host (${toolchain.cpuBaseline}) and destination runtime (${target.cpuBaseline}).`,
    );
  }
}

function assertValidTargetForMode(
  mode: StandaloneBunCompileMode,
  target: string | undefined,
  hostAbi: BunRuntimeAbiDescriptor = detectHostRuntimeAbi(),
): void {
  if (mode !== "aot" || target === undefined) return;
  const parsed = parseBunTargetDescriptor(target);
  if (
    !parsed
    || parsed.platform !== hostAbi.platform
    || parsed.arch !== hostAbi.arch
    || (hostAbi.libc !== "unknown" && parsed.libc !== hostAbi.libc)
  ) {
    throw new StandaloneBunBinaryError(
      "AOT_CROSS_COMPILE_UNSUPPORTED",
      `Bun '--aot' does not support cross-compilation to '--target=${target}' from host ${hostAbi.platform}/${hostAbi.arch}/${hostAbi.libc}. `
        + `Use default '--bytecode' ('mode: "bytecode"') for cross-target builds or compile '--aot' natively inside an identical ABI environment.`,
    );
  }
}

/**
 * Compile a compiled SupaCloud `bun-native` entrypoint into a self-contained
 * single-file executable via `bun build --compile`.
 *
 * Defaults to `mode: "bytecode"` (`--compile --bytecode --trim --format=esm`),
 * preserving JSC's runtime FTL JIT for steady-state server and worker throughput.
 */
function resolveEffectiveTierSettings(options: {
  readonly tier?: AotDeliveryTier;
  readonly mode?: StandaloneBunCompileMode;
  readonly pureAot?: boolean;
  readonly verifyZeroEval?: boolean;
  readonly disallowElysiaAdapter?: boolean;
}): {
  readonly tier?: AotDeliveryTier;
  readonly mode: StandaloneBunCompileMode;
  readonly pureAot: boolean;
  readonly verifyZeroEval: boolean;
  readonly disallowElysiaAdapter: boolean;
} {
  if (options.tier === undefined) {
    const mode = options.mode ?? "bytecode";
    return {
      mode,
      pureAot: options.pureAot === true,
      verifyZeroEval: options.verifyZeroEval ?? (mode === "aot"),
      disallowElysiaAdapter: options.disallowElysiaAdapter !== false,
    };
  }
  const tierDefaults = resolveAotDeliveryTier(options.tier);
  if (options.mode !== undefined && options.mode !== tierDefaults.mode) {
    throw new Error(`Tier "${options.tier}" enforces mode="${tierDefaults.mode}"; conflicting mode="${options.mode}" is forbidden.`);
  }
  if (tierDefaults.pureAot && options.pureAot === false) {
    throw new Error(`Tier "${options.tier}" enforces pureAot=true; pureAot=false is forbidden.`);
  }
  if (options.verifyZeroEval === false) {
    throw new Error(`Tier "${options.tier}" enforces verifyZeroEval=true.`);
  }
  if (options.disallowElysiaAdapter === false) {
    throw new Error(`Tier "${options.tier}" enforces zero-Elysia pure bun-native bundles (disallowElysiaAdapter=true).`);
  }
  return {
    tier: options.tier,
    mode: tierDefaults.mode,
    pureAot: options.pureAot ?? tierDefaults.pureAot,
    verifyZeroEval: true,
    disallowElysiaAdapter: true,
  };
}

export async function compileStandaloneBunBinary(
  options: StandaloneBunBinaryOptions,
): Promise<StandaloneBunBinaryArtifact> {
  const cwd: string = options.cwd ? resolve(options.cwd) : process.cwd();
  const entrypoint: string = resolve(cwd, options.entrypoint);
  const outfile: string = resolve(cwd, options.outfile);
  const resolvedTier = resolveEffectiveTierSettings(options);
  const mode: StandaloneBunCompileMode = resolvedTier.mode;
  const effectivePureAot: boolean = resolvedTier.pureAot;
  const bunBin: string = options.bunExecutable ?? process.execPath;

  assertValidTargetForMode(mode, options.target);

  const verifyZeroEval = resolvedTier.verifyZeroEval;
  if (verifyZeroEval) {
    const preBundle = await Bun.build({
      entrypoints: [entrypoint],
      target: "bun",
      format: "esm",
      packages: "bundle",
      splitting: false,
      sourcemap: "none",
      env: "disable",
      ...(mode === "aot" ? { conditions: ["aot"] } : {}),
      minify: options.minify === false
        ? false
        : (mode === "aot" ? true : { whitespace: true, syntax: true, identifiers: false }),
      metafile: true,
      throw: false,
    });
    if (!preBundle.success || preBundle.outputs.length === 0) {
      const reason = preBundle.logs.map((l) => l.message).filter(Boolean).join("\n");
      throw new Error(`Zero-eval pre-verification bundle failed for '${entrypoint}': ${reason}`);
    }
    const metafileInputPaths = Object.keys(preBundle.metafile?.inputs ?? {}).map((inputPath) =>
      resolve(process.cwd(), inputPath),
    );
    for (const out of preBundle.outputs) {
      if (/\.[cm]?js$/u.test(out.path)) {
        const outText = await out.text();
        verifySelfContainedZeroEvalBundle(outText, {
          label: entrypoint,
          disallowEval: true,
          disallowDynamicImport: true,
          disallowNativeAddons: true,
          requireSelfContained: true,
          disallowElysiaAdapter: true,
        });
        assertPortableBundle(outText, {
          label: entrypoint,
          inputPaths: metafileInputPaths,
        });
      }
    }
  }

  const normalizeOrderPaths = (input: string | readonly string[] | undefined): string[] => {
    if (input === undefined) return [];
    const rawList = typeof input === "string" ? [input] : [...input];
    return rawList.map((p) => p.trim()).filter((p) => p.length > 0).map((p) => resolve(cwd, p));
  };
  const resolvedBytecodeOrders = mode === "bytecode" ? normalizeOrderPaths(options.bytecodeOrder) : [];
  const resolvedAotOrders = mode === "aot" ? normalizeOrderPaths(options.aotOrder) : [];

  const args: string[] = [
    "--no-env-file",
    "build",
    entrypoint,
    "--compile",
    mode === "aot" ? "--aot" : "--bytecode",
    ...(mode === "aot" ? ["--conditions=aot"] : ["--format=esm"]),
    ...(resolvedBytecodeOrders.length > 0 ? [`--bytecode-order=${resolvedBytecodeOrders.join(",")}`] : []),
    ...(mode === "aot" && options.aotRecordOrder === true ? ["--aot-record-order"] : []),
    ...(resolvedAotOrders.length > 0 ? [`--aot-order=${resolvedAotOrders.join(",")}`] : []),
    ...(options.trim !== false ? ["--trim"] : []),
    ...(options.minify !== false
      ? (mode === "aot" ? ["--minify"] : ["--minify-whitespace", "--minify-syntax"])
      : []),
    ...(options.target ? [`--target=${options.target}`] : []),
  ];

  const effectiveDefines: Record<string, string> = {
    ...(effectivePureAot ? { __SUPACLOUD_PURE_AOT__: "true" } : {}),
    ...(options.define ?? {}),
  };
  for (const [key, value] of Object.entries(effectiveDefines)) {
    args.push("--define", `${key}=${value}`);
  }
  args.push("--outfile", outfile);

  const environment: Record<string, string> = {};
  for (const envKey of ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SystemRoot", "BUN_INSTALL"]) {
    const val = process.env[envKey];
    if (val !== undefined) environment[envKey] = val;
  }

  await mkdir(dirname(outfile), { recursive: true });
  const child = Bun.spawn([bunBin, ...args], {
    cwd,
    env: environment,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const stdoutPromise = typeof child.stdout === "number" || !child.stdout
    ? Promise.resolve("")
    : new Response(child.stdout).text();
  const stderrPromise = typeof child.stderr === "number" || !child.stderr
    ? Promise.resolve("")
    : new Response(child.stderr).text();
  const [stdout, stderr, exitCode] = await Promise.all([
    stdoutPromise,
    stderrPromise,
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
    ...(resolvedTier.tier === undefined ? {} : { tier: resolvedTier.tier }),
    pureAot: effectivePureAot,
    args,
    stdout,
    stderr,
  };
}

/**
 * Hardened Stage-2 node-local derived binary compiler.
 *
 * Operates exclusively on a Stage-1 immutable, SHA-256-verified, self-contained,
 * zero-eval `bundle/index.js` artifact inside an isolated empty sandbox directory
 * with scrubbed environment variables (zero secrets, zero `.env`, zero `node_modules`),
 * pinned Bun toolchain/ABI attestation, hard wall-clock timeout, and output size cap.
 * Never mutates or deletes the canonical Stage-1 `bundlePath` so profile switching and
 * instant rollback to `bundle/index.js` remain available at all times.
 */
export async function compileDerivedDeliveryBinary(
  options: Stage2DerivedBinaryOptions,
): Promise<DerivedDeliveryBinaryArtifact> {
  const sourceBundlePath = resolve(options.bundlePath);
  const outfile = resolve(options.outfile);
  const resolvedTier = resolveEffectiveTierSettings({
    ...options,
    verifyZeroEval: true,
  });
  const mode: StandaloneBunCompileMode = resolvedTier.mode;
  const effectivePureAot = resolvedTier.pureAot;
  const bunBin = options.bunExecutable ?? process.execPath;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const maxOutputBytes = options.maxOutputBytes ?? 256 * 1024 * 1024;
  const expectedDigest = options.expectedSha256.trim().toLowerCase();

  // 1. Cryptographic Stage-1 digest check BEFORE invoking Bun
  const bundleBytes = await readFile(sourceBundlePath);
  const actualBundleSha256 = createHash("sha256").update(bundleBytes).digest("hex");
  if (!/^[a-f0-9]{64}$/u.test(expectedDigest) || actualBundleSha256 !== expectedDigest) {
    throw new StandaloneBunBinaryError(
      "BUNDLE_DIGEST_MISMATCH",
      `Stage-1 bundle SHA-256 mismatch for '${options.objectId ?? sourceBundlePath}': expected '${expectedDigest}', got '${actualBundleSha256}'.`,
    );
  }

  // 2. Self-contained, zero-eval, zero-dynamic-import, zero-native-addon gate BEFORE invoking Bun
  const bundleSource = new TextDecoder("utf-8", { fatal: true }).decode(bundleBytes);
  let verifiedSummary: ReturnType<typeof verifySelfContainedZeroEvalBundle>;
  try {
    verifiedSummary = verifySelfContainedZeroEvalBundle(bundleSource, {
      label: options.objectId ? `${options.objectId}:${basename(sourceBundlePath)}` : sourceBundlePath,
      disallowEval: true,
      disallowDynamicImport: true,
      disallowNativeAddons: true,
      requireSelfContained: true,
      disallowElysiaAdapter: resolvedTier.disallowElysiaAdapter,
    });
    assertPortableBundle(bundleSource, {
      label: options.objectId ?? sourceBundlePath,
    });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    const violation = (err as Partial<ZeroEvalBundleVerificationError>).code;
    throw new StandaloneBunBinaryError(
      "BUNDLE_ZERO_EVAL_REJECTED",
      `Stage-1 bundle failed Stage-2 safety verification (${violation ?? "UNKNOWN"}): ${reason}`,
      { cause: err },
    );
  }

  // 3. Controlled Bun toolchain & ABI/libc attestation
  const toolchain = await probeBunToolchainAbi(bunBin);
  assertCompatibleRuntimeAbi(toolchain, {
    ...(options.expectedRuntimeAbi === undefined ? {} : { runtimeAbi: options.expectedRuntimeAbi }),
    ...(options.expectedBunVersion === undefined ? {} : { bunVersion: options.expectedBunVersion }),
    ...(options.expectedBunRevision === undefined ? {} : { bunRevision: options.expectedBunRevision }),
  });

  // 4. Isolated subprocess sandbox: empty directory, scrubbed env, --no-env-file, hard timeout & size cap
  const sandboxRoot = await mkdtemp(join(tmpdir(), "supacloud-stage2-sandbox-"));
  const sandboxWorkDir = join(sandboxRoot, "work");
  const sandboxHomeDir = join(sandboxRoot, "home");
  const sandboxTmpDir = join(sandboxRoot, "tmp");
  const sandboxOutDir = join(sandboxRoot, "out");
  await Promise.all([
    mkdir(sandboxWorkDir, { recursive: true }),
    mkdir(sandboxHomeDir, { recursive: true }),
    mkdir(sandboxTmpDir, { recursive: true }),
    mkdir(sandboxOutDir, { recursive: true }),
  ]);

  try {
    const sandboxEntryFilename = /\.aot\.ts$/iu.test(sourceBundlePath)
      ? "index.aot.ts"
      : /\.[cm]?ts$/iu.test(sourceBundlePath)
        ? "index.ts"
        : "index.js";
    const sandboxEntry = join(sandboxWorkDir, sandboxEntryFilename);
    const sandboxOutBin = join(sandboxOutDir, process.platform === "win32" ? "derived.exe" : "derived-bin");
    await writeFile(sandboxEntry, bundleBytes);

    const stageOrderFiles = async (
      rawOrder: string | readonly string[] | undefined,
      prefix: string,
    ): Promise<string[]> => {
      if (rawOrder === undefined) return [];
      const list = (typeof rawOrder === "string" ? [rawOrder] : [...rawOrder])
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      const stagedPaths: string[] = [];
      for (let idx = 0; idx < list.length; idx += 1) {
        const orderBytes = await readFile(resolve(list[idx]!));
        const dest = join(sandboxWorkDir, `${prefix}-${String(idx)}.order`);
        await writeFile(dest, orderBytes);
        stagedPaths.push(dest);
      }
      return stagedPaths;
    };

    const stagedBytecodeOrders = mode === "bytecode"
      ? await stageOrderFiles(options.bytecodeOrder, "bytecode")
      : [];
    const stagedAotOrders = mode === "aot"
      ? await stageOrderFiles(options.aotOrder, "aot")
      : [];

    const args: string[] = [
      "--no-env-file",
      "build",
      sandboxEntry,
      "--compile",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--no-compile-autoload-tsconfig",
      "--no-compile-autoload-package-json",
      mode === "aot" ? "--aot" : "--bytecode",
      ...(mode === "bytecode" ? ["--format=esm"] : []),
      ...(stagedBytecodeOrders.length > 0 ? [`--bytecode-order=${stagedBytecodeOrders.join(",")}`] : []),
      ...(mode === "aot" && options.aotRecordOrder === true ? ["--aot-record-order"] : []),
      ...(stagedAotOrders.length > 0 ? [`--aot-order=${stagedAotOrders.join(",")}`] : []),
      ...(options.trim !== false ? ["--trim"] : []),
      ...(options.minify !== false
        ? (mode === "aot" ? ["--minify"] : ["--minify-whitespace", "--minify-syntax"])
        : []),
      ...(effectivePureAot ? ["--define", "__SUPACLOUD_PURE_AOT__=true"] : []),
      "--outfile",
      sandboxOutBin,
    ];

    const sandboxEnv: Record<string, string> = {
      HOME: sandboxHomeDir,
      TMPDIR: sandboxTmpDir,
      TMP: sandboxTmpDir,
      TEMP: sandboxTmpDir,
      DO_NOT_TRACK: "1",
      BUN_CONFIG_NO_CLEAR_TERMINAL: "1",
    };
    if (process.env["PATH"]) sandboxEnv["PATH"] = process.env["PATH"];
    if (process.env["SystemRoot"]) sandboxEnv["SystemRoot"] = process.env["SystemRoot"];

    const child = Bun.spawn([bunBin, ...args], {
      cwd: sandboxWorkDir,
      env: sandboxEnv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    let stdout = "";
    let stderr = "";
    let exitCode: number;
    try {
      const stdoutPromise = typeof child.stdout === "number" || !child.stdout
        ? Promise.resolve("")
        : new Response(child.stdout).text();
      const stderrPromise = typeof child.stderr === "number" || !child.stderr
        ? Promise.resolve("")
        : new Response(child.stderr).text();
      [stdout, stderr, exitCode] = await Promise.all([
        stdoutPromise,
        stderrPromise,
        child.exited,
      ]);
    } finally {
      clearTimeout(timer);
      if (child.exitCode === null) {
        child.kill("SIGKILL");
        await child.exited;
      }
    }

    if (timedOut) {
      throw new StandaloneBunBinaryError(
        "STAGE2_COMPILE_TIMEOUT",
        `Stage-2 sandboxed binary compilation exceeded ${String(timeoutMs)}ms timeout and was terminated.`,
      );
    }
    if (exitCode !== 0) {
      throw new StandaloneBunBinaryError(
        "STAGE2_COMPILE_FAILED",
        `Stage-2 sandboxed ${mode.toUpperCase()} compilation failed (exit ${String(exitCode)}):\n${(stderr || stdout).trim()}`,
      );
    }

    const outStat = await stat(sandboxOutBin);
    if (outStat.size > maxOutputBytes) {
      throw new StandaloneBunBinaryError(
        "STAGE2_OUTPUT_LIMIT_EXCEEDED",
        `Stage-2 compiled binary (${String(outStat.size)} bytes) exceeds maxOutputBytes (${String(maxOutputBytes)} bytes).`,
      );
    }

    const outBytes = await readFile(sandboxOutBin);
    const outSha256 = createHash("sha256").update(outBytes).digest("hex");

    await mkdir(dirname(outfile), { recursive: true });
    const stageOutTmp = `${outfile}.tmp-${String(process.pid)}-${Math.random().toString(36).slice(2)}`;
    try {
      await copyFile(sandboxOutBin, stageOutTmp);
      await rename(stageOutTmp, outfile);
    } catch (moveErr) {
      await rm(stageOutTmp, { force: true }).catch(() => undefined);
      throw moveErr;
    }

    return {
      outfile,
      bytes: outStat.size,
      sha256: outSha256,
      mode,
      ...(resolvedTier.tier === undefined ? {} : { tier: resolvedTier.tier }),
      pureAot: effectivePureAot,
      ...(options.objectId === undefined ? {} : { objectId: options.objectId }),
      sourceBundlePath,
      sourceBundleSha256: actualBundleSha256,
      runtimeImports: verifiedSummary.runtimeImports,
      toolchain,
      sandboxed: true,
      args,
    };
  } finally {
    await rm(sandboxRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Normalize untyped `.js`/`.mjs`/`.cjs` dependency parameters as optional (`= globalThis.__scAotUndef`)
 * when bundling type-preserving Stage-1 `index.aot.ts` (`Bun.build({ dts: true })`), preventing
 * TypeScript `TS2554` arity mismatches at TS -> JS dependency boundaries while preserving
 * identical JavaScript runtime semantics (`undefined` default, unchanged `arguments.length`).
 */
async function normalizeUntypedJsOptionalParametersForAotDts(sourceText: string, filePath: string): Promise<string> {
  const sf = await ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const edits: Array<{ readonly pos: number; readonly order: number; readonly insert: string }> = [];

  const visit = (node: ts.Node): void => {
    if (
      (ts.isFunctionDeclaration(node)
        || ts.isFunctionExpression(node)
        || ts.isArrowFunction(node)
        || ts.isMethodDeclaration(node)
        || ts.isConstructorDeclaration(node))
      && node.body !== undefined
      && node.parameters.length > 0
    ) {
      if (ts.isArrowFunction(node) && node.parameters.length === 1) {
        const onlyParam = node.parameters[0]!;
        if (
          !onlyParam.dotDotDotToken
          && !onlyParam.initializer
          && !onlyParam.questionToken
          && !onlyParam.type
        ) {
          const headerStart = node.modifiers ? node.modifiers.end : node.getStart(sf);
          const paramStart = onlyParam.getStart(sf);
          const paramEnd = onlyParam.getEnd();
          const prefixSlice = sourceText.slice(headerStart, paramStart);
          if (!prefixSlice.includes("(")) {
            edits.push({ pos: paramStart, order: 0, insert: "(" });
            edits.push({ pos: paramEnd, order: 1, insert: " = globalThis.__scAotUndef)" });
          } else {
            edits.push({ pos: paramEnd, order: 1, insert: " = globalThis.__scAotUndef" });
          }
        }
      } else {
        for (const param of node.parameters) {
          if (!param.dotDotDotToken && !param.initializer && !param.questionToken && !param.type) {
            edits.push({ pos: param.getEnd(), order: 1, insert: " = globalThis.__scAotUndef" });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  if (edits.length === 0) return sourceText;

  edits.sort((a, b) => (b.pos !== a.pos ? b.pos - a.pos : b.order - a.order));
  let out = sourceText;
  for (const edit of edits) {
    out = `${out.slice(0, edit.pos)}${edit.insert}${out.slice(edit.pos)}`;
  }
  return out;
}

function createAotDtsJsOptionalParamsPlugin(): BunPlugin {
  return {
    name: "supacloud-aot-js-optional-params",
    setup(build) {
      build.onLoad({ filter: /\.[cm]?js$/iu }, async (args) => {
        const raw = await readFile(args.path, "utf8");
        return {
          contents: await normalizeUntypedJsOptionalParametersForAotDts(raw, args.path),
          loader: "js",
        };
      });
    },
  };
}

function collectBindingIdentifiers(name: ts.BindingName, target: Set<string>): void {
  if (ts.isIdentifier(name)) {
    target.add(name.text);
    return;
  }
  for (const element of name.elements) {
    if (!ts.isOmittedExpression(element) && element.name) {
      collectBindingIdentifiers(element.name, target);
    }
  }
}

function leftmostEntityIdentifier(entity: ts.EntityName): string {
  let current: ts.EntityName = entity;
  while (ts.isQualifiedName(current)) {
    current = current.left;
  }
  return current.text;
}

function collectTopLevelInputCandidateNames(sf: ts.SourceFile, target: Set<string>): void {
  for (const stmt of sf.statements) {
    if (
      ts.isInterfaceDeclaration(stmt)
      || ts.isTypeAliasDeclaration(stmt)
      || ts.isClassDeclaration(stmt)
      || ts.isEnumDeclaration(stmt)
      || ts.isFunctionDeclaration(stmt)
    ) {
      if (stmt.name) target.add(stmt.name.text);
    } else if (ts.isModuleDeclaration(stmt) && ts.isIdentifier(stmt.name)) {
      target.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        collectBindingIdentifiers(decl.name, target);
      }
    } else if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      const clause = stmt.importClause;
      if (clause.name) target.add(clause.name.text);
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          target.add(clause.namedBindings.name.text);
        } else {
          for (const spec of clause.namedBindings.elements) {
            target.add(spec.name.text);
            if (spec.propertyName) target.add(spec.propertyName.text);
          }
        }
      }
    }
  }
}

/**
 * Synthesize zero-runtime ambient type stubs for external `.d.ts`-only imports and
 * tree-shaken classes/constants erased when `Bun.build({ packages: "bundle", dts: true })`
 * inlines `.js` dependencies into Stage-1 `index.aot.ts`, ensuring Stage-2 `--compile --aot`
 * succeeds inside an isolated zero-`node_modules` sandbox.
 */
async function synthesizeSelfContainedAotTsTypeStubs(
  rawAotText: string,
  inputPaths: readonly string[],
): Promise<string> {
  const candidateInputNames = new Set<string>();
  for (const inputPath of inputPaths) {
    if (!/\.[cm]?tsx?$/iu.test(inputPath) || !existsSync(inputPath)) continue;
    try {
      const inputText = await readFile(inputPath, "utf8");
      const inputSf = await ts.createSourceFile(inputPath, inputText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
      collectTopLevelInputCandidateNames(inputSf, candidateInputNames);
    } catch {
      // Ignore unreadable transient inputs.
    }
  }
  if (candidateInputNames.size === 0) return rawAotText;

  const isCandidateSymbol = (ident: string): boolean => {
    if (ident === "const" || /^(?:Int|Uint|Float|BigInt|BigUint)\d+Array$/u.test(ident)) return false;
    if (candidateInputNames.has(ident)) return true;
    const base = ident.replace(/[0-9]+$/u, "");
    return base.length > 0 && candidateInputNames.has(base);
  };

  const sf = await ts.createSourceFile("index.aot.ts", rawAotText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const declaredTypes = new Set<string>();
  const declaredValues = new Set<string>();

  for (const stmt of sf.statements) {
    if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) {
      declaredTypes.add(stmt.name.text);
    } else if (ts.isClassDeclaration(stmt) || ts.isEnumDeclaration(stmt)) {
      if (stmt.name) {
        declaredTypes.add(stmt.name.text);
        declaredValues.add(stmt.name.text);
      }
    } else if (ts.isFunctionDeclaration(stmt)) {
      if (stmt.name) declaredValues.add(stmt.name.text);
    } else if (ts.isModuleDeclaration(stmt) && ts.isIdentifier(stmt.name)) {
      declaredTypes.add(stmt.name.text);
      declaredValues.add(stmt.name.text);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        collectBindingIdentifiers(decl.name, declaredValues);
      }
    }
  }

  const builtinRuntimeModules = new Set<string>([
    "bun",
    ...builtinModules,
    ...builtinModules.map((modName) => `node:${modName}`),
  ]);
  const isBuiltinRuntimeSpecifier = (spec: string): boolean =>
    spec.startsWith("node:") || spec.startsWith("bun:") || builtinRuntimeModules.has(spec);
  const strippedImportRanges: Array<{ readonly start: number; readonly end: number }> = [];

  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      const clause = stmt.importClause;
      const clauseTypeOnly = clause.phaseModifier === ts.SyntaxKind.TypeKeyword;
      const allNamedTypeOnly =
        !clause.name
        && Boolean(
          clause.namedBindings
          && ts.isNamedImports(clause.namedBindings)
          && clause.namedBindings.elements.length > 0
          && clause.namedBindings.elements.every((spec) => spec.isTypeOnly),
        );
      const modSpec = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : "";
      if ((clauseTypeOnly || allNamedTypeOnly) && !isBuiltinRuntimeSpecifier(modSpec)) {
        strippedImportRanges.push({ start: stmt.getStart(sf), end: stmt.getEnd() });
        continue;
      }
      if (clause.name) {
        declaredTypes.add(clause.name.text);
        if (!clauseTypeOnly) declaredValues.add(clause.name.text);
      }
      if (clause.namedBindings) {
        if (ts.isNamespaceImport(clause.namedBindings)) {
          declaredTypes.add(clause.namedBindings.name.text);
          if (!clauseTypeOnly) declaredValues.add(clause.namedBindings.name.text);
        } else {
          for (const spec of clause.namedBindings.elements) {
            declaredTypes.add(spec.name.text);
            if (!clauseTypeOnly && !spec.isTypeOnly) declaredValues.add(spec.name.text);
          }
        }
      }
    }
  }

  const missingTypes = new Map<string, number>();
  const missingHeritageTypes = new Map<string, number>();
  const missingNamespaces = new Map<string, Map<string, number>>();
  const missingValueQueries = new Set<string>();
  const activeTypeParams = new Set<string>();

  const visit = (node: ts.Node): void => {
    const addedParams: string[] = [];
    const maybeTypeParams = (node as { readonly typeParameters?: readonly ts.TypeParameterDeclaration[] }).typeParameters;
    if (maybeTypeParams) {
      for (const tp of maybeTypeParams) {
        if (!activeTypeParams.has(tp.name.text)) {
          activeTypeParams.add(tp.name.text);
          addedParams.push(tp.name.text);
        }
      }
    }
    if (ts.isInferTypeNode(node)) {
      const tpName = node.typeParameter.name.text;
      if (!activeTypeParams.has(tpName)) {
        activeTypeParams.add(tpName);
        addedParams.push(tpName);
      }
    }
    if (ts.isMappedTypeNode(node) && node.typeParameter) {
      const tpName = node.typeParameter.name.text;
      if (!activeTypeParams.has(tpName)) {
        activeTypeParams.add(tpName);
        addedParams.push(tpName);
      }
    }

    if (ts.isTypeQueryNode(node)) {
      const root = leftmostEntityIdentifier(node.exprName);
      if (!declaredValues.has(root) && isCandidateSymbol(root)) {
        missingValueQueries.add(root);
      }
    } else if (ts.isTypeReferenceNode(node)) {
      const arity = node.typeArguments?.length ?? 0;
      if (ts.isQualifiedName(node.typeName)) {
        const root = leftmostEntityIdentifier(node.typeName);
        if (!declaredTypes.has(root) && !declaredValues.has(root) && isCandidateSymbol(root)) {
          if (ts.isIdentifier(node.typeName.left)) {
            const members = missingNamespaces.get(root) ?? new Map<string, number>();
            const memberName = node.typeName.right.text;
            members.set(memberName, Math.max(members.get(memberName) ?? 0, arity));
            missingNamespaces.set(root, members);
          }
        }
      } else {
        const ident = node.typeName.text;
        if (!activeTypeParams.has(ident) && !declaredTypes.has(ident) && isCandidateSymbol(ident)) {
          missingTypes.set(ident, Math.max(missingTypes.get(ident) ?? 0, arity));
        }
      }
    } else if (ts.isExpressionWithTypeArguments(node) && ts.isIdentifier(node.expression)) {
      const ident = node.expression.text;
      const arity = node.typeArguments?.length ?? 0;
      if (!activeTypeParams.has(ident) && !declaredTypes.has(ident) && isCandidateSymbol(ident)) {
        missingHeritageTypes.set(ident, Math.max(missingHeritageTypes.get(ident) ?? 0, arity));
      }
    }

    ts.forEachChild(node, visit);
    for (const p of addedParams) activeTypeParams.delete(p);
  };

  visit(sf);

  const renderGenericParams = (arity: number): string =>
    arity <= 0
      ? ""
      : `<${Array.from({ length: arity }, (_, idx) => `__T${String(idx)} = unknown`).join(", ")}>`;

  const stubs: string[] = [];
  let needsErasedExternalHelper = false;
  for (const valName of [...missingValueQueries].sort()) {
    needsErasedExternalHelper = true;
    stubs.push(`declare const ${valName}: Record<string, __ScAotErasedExternal>;`);
  }
  for (const [ns, members] of [...missingNamespaces.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    needsErasedExternalHelper = true;
    const body = [...members.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([memberName, arity]) => `type ${memberName}${renderGenericParams(arity)} = __ScAotErasedExternal;`)
      .join(" ");
    stubs.push(`declare namespace ${ns} { ${body} }`);
  }
  const nonGenericDeclaredTypes = new Set<string>();
  for (const stmt of sf.statements) {
    if (
      (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isClassDeclaration(stmt))
      && stmt.name
      && (!stmt.typeParameters || stmt.typeParameters.length === 0)
    ) {
      nonGenericDeclaredTypes.add(stmt.name.text);
    }
  }
  const allTypeNames = new Set<string>([...missingTypes.keys(), ...missingHeritageTypes.keys()]);
  for (const typeName of [...allTypeNames].sort()) {
    if (missingNamespaces.has(typeName)) continue;
    const arity = Math.max(missingTypes.get(typeName) ?? 0, missingHeritageTypes.get(typeName) ?? 0);
    const baseName = typeName.replace(/[0-9]+$/u, "");
    if (arity === 0 && !missingHeritageTypes.has(typeName) && baseName.length > 0 && nonGenericDeclaredTypes.has(baseName)) {
      stubs.push(`type ${typeName} = ${baseName};`);
    } else if (missingHeritageTypes.has(typeName)) {
      needsErasedExternalHelper = true;
      stubs.push(`interface ${typeName}${renderGenericParams(arity)} { readonly [key: string]: __ScAotErasedExternal; }`);
    } else {
      needsErasedExternalHelper = true;
      stubs.push(`type ${typeName}${renderGenericParams(arity)} = __ScAotErasedExternal;`);
    }
  }
  if (stubs.length === 0 && strippedImportRanges.length === 0) return rawAotText;
  if (needsErasedExternalHelper && !declaredTypes.has("__ScAotErasedExternal")) {
    stubs.unshift("type __ScAotErasedExternal = ReturnType<typeof JSON.parse>;");
  }

  let cleanedAotText = rawAotText;
  if (strippedImportRanges.length > 0) {
    strippedImportRanges.sort((a, b) => b.start - a.start);
    for (const range of strippedImportRanges) {
      cleanedAotText = `${cleanedAotText.slice(0, range.start)}${cleanedAotText.slice(range.end)}`;
    }
  }
  if (stubs.length === 0) return cleanedAotText;

  const headerMatch = /^\/\/ @bun\r?\n/u.exec(cleanedAotText);
  if (headerMatch) {
    return `${headerMatch[0]}${stubs.join("\n")}\n${cleanedAotText.slice(headerMatch[0].length)}`;
  }
  return `${stubs.join("\n")}\n${cleanedAotText}`;
}

/**
 * Build a self-contained Stage-1 delivery bundle (`index.js` plus type-preserving
 * `index.aot.ts` via `Bun.build({ target: "bun", conditions: ["aot"], dts: true })` when type-clean)
 * verified against `verifySelfContainedZeroEvalBundle` and `assertPortableBundle`, ready for
 * Stage-2 target-server compilation via `compileDerivedDeliveryBinary` without shipping project
 * TypeScript sources or `node_modules`.
 */
export async function bundleStage1AotArtifact(
  options: Stage1AotBundleOptions,
): Promise<Stage1AotBundleArtifact> {
  const cwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const entrypoint = resolve(cwd, options.entrypoint);
  const outdir = resolve(cwd, options.outdir);
  const disallowElysiaAdapter = options.disallowElysiaAdapter !== false;

  const effectiveDefines: Record<string, string> = {
    ...(options.pureAot === true ? { __SUPACLOUD_PURE_AOT__: "true" } : {}),
    ...(options.define ?? {}),
  };

  // 1. Canonical self-contained ESM `index.js` bundle (preserve identifiers for Stage-2 JSC FTL JIT)
  const jsBuild = await Bun.build({
    entrypoints: [entrypoint],
    target: "bun",
    format: "esm",
    packages: "bundle",
    splitting: false,
    sourcemap: "none",
    env: "disable",
    minify: options.minify === false
      ? false
      : { whitespace: true, syntax: true, identifiers: false },
    define: effectiveDefines,
    metafile: true,
    throw: false,
  });
  if (!jsBuild.success || jsBuild.outputs.length === 0) {
    const reason = jsBuild.logs.map((l) => l.message).filter(Boolean).join("\n");
    throw new Error(`Stage-1 JS bundle build failed for '${entrypoint}': ${reason}`);
  }
  const jsInputPaths = Object.keys(jsBuild.metafile?.inputs ?? {}).map((inputPath) =>
    resolve(process.cwd(), inputPath),
  );
  const primaryJsOut = jsBuild.outputs.find((o) => /\.[cm]?js$/u.test(o.path)) ?? jsBuild.outputs[0]!;
  const jsBytes = new Uint8Array(await primaryJsOut.arrayBuffer());
  const jsText = new TextDecoder("utf-8", { fatal: true }).decode(jsBytes);
  const jsVerified = verifySelfContainedZeroEvalBundle(jsText, {
    label: "index.js",
    disallowEval: true,
    disallowDynamicImport: true,
    disallowNativeAddons: true,
    requireSelfContained: true,
    disallowElysiaAdapter,
  });
  assertPortableBundle(jsText, {
    label: "index.js",
    inputPaths: jsInputPaths,
  });
  const runtimeImports = new Set<string>(jsVerified.runtimeImports);

  await mkdir(outdir, { recursive: true });
  const jsPath = join(outdir, "index.js");
  await writeFile(jsPath, jsBytes);
  const jsSha256 = createHash("sha256").update(jsBytes).digest("hex");

  // 2. Type-preserving `index.aot.ts` bundle via `Bun.build` with `conditions: ["aot"]` & `dts: true`
  const dtsTmpDir = await mkdtemp(join(tmpdir(), "supacloud-stage1-dts-"));
  let aotTsArtifact:
    | { readonly path: string; readonly bytes: number; readonly sha256: string }
    | undefined;

  try {
    const cwdTsconfig = join(cwd, "tsconfig.json");
    const dtsBuild = await Bun.build({
      entrypoints: [entrypoint],
      outdir: dtsTmpDir,
      target: "bun",
      format: "esm",
      packages: "bundle",
      splitting: false,
      sourcemap: "none",
      env: "disable",
      conditions: ["aot"],
      dts: true,
      ...(existsSync(cwdTsconfig) ? { tsconfig: cwdTsconfig } : {}),
      define: effectiveDefines,
      plugins: [createAotDtsJsOptionalParamsPlugin()],
      metafile: true,
      throw: false,
    });
    const stem = basename(entrypoint).replace(/\.[cm]?[jt]sx?$/iu, "");
    const candidateAotTs = join(dtsTmpDir, `${stem}.aot.ts`);
    if (dtsBuild.success && existsSync(candidateAotTs)) {
      const dtsInputPaths = Object.keys(dtsBuild.metafile?.inputs ?? {}).map((inputPath) =>
        resolve(process.cwd(), inputPath),
      );
      const rawAotBytes = await readFile(candidateAotTs);
      const rawAotText = new TextDecoder("utf-8", { fatal: true }).decode(rawAotBytes);
      const finalAotText = await synthesizeSelfContainedAotTsTypeStubs(rawAotText, dtsInputPaths);
      const finalAotBytes = new TextEncoder().encode(finalAotText);
      const aotVerified = verifySelfContainedZeroEvalBundle(finalAotText, {
        label: "index.aot.ts",
        disallowEval: true,
        disallowDynamicImport: true,
        disallowNativeAddons: true,
        requireSelfContained: true,
        disallowElysiaAdapter,
      });
      assertPortableBundle(finalAotText, {
        label: "index.aot.ts",
        inputPaths: dtsInputPaths,
      });
      for (const rt of aotVerified.runtimeImports) runtimeImports.add(rt);
      const aotTsPath = join(outdir, "index.aot.ts");
      await writeFile(aotTsPath, finalAotBytes);
      aotTsArtifact = {
        path: aotTsPath,
        bytes: finalAotBytes.byteLength,
        sha256: createHash("sha256").update(finalAotBytes).digest("hex"),
      };
    }
  } finally {
    await rm(dtsTmpDir, { recursive: true, force: true }).catch(() => undefined);
  }

  if (aotTsArtifact === undefined) {
    // Some published sibling packages can ship .aot.ts files whose duplicated
    // local type names prevent Bun's declaration pass from typechecking the
    // project entry. Fall back to the already verified zero-eval JS bundle so
    // Stage-2 --aot derivation remains available instead of failing Stage-1.
    const aotTsPath = join(outdir, "index.aot.js");
    await writeFile(aotTsPath, jsBytes);
    aotTsArtifact = {
      path: aotTsPath,
      bytes: jsBytes.byteLength,
      sha256: jsSha256,
    };
  }

  return {
    jsPath,
    jsBytes: jsBytes.byteLength,
    jsSha256,
    ...(aotTsArtifact === undefined ? {} : {
      aotTsPath: aotTsArtifact.path,
      aotTsBytes: aotTsArtifact.bytes,
      aotTsSha256: aotTsArtifact.sha256,
    }),
    runtimeImports: [...runtimeImports].sort(),
  };
}

export interface SupacloudCompilerBinaryOptions {
  /** Destination path for the compiled `supacloudc` executable. */
  readonly outfile: string;
  /** Optional override for the compiler CLI entrypoint (defaults to `@supacloud/compiler`'s own `cli.ts`/`cli.js`). */
  readonly cliEntrypoint?: string;
  /**
   * Compilation profile for `supacloudc`.
   * Restricted to `"bytecode"` (`--compile --bytecode --trim --format=esm`): the compiler CLI
   * loads user config, GraphQL schema, governance, and OpenAPI modules dynamically at build time,
   * whereas `"aot"` (`--compile-aot`) enforces strict zero-eval / zero-dynamic-import for
   * generated application and function runtime artifacts.
   */
  readonly mode?: "bytecode";
  readonly target?: string;
  readonly trim?: boolean;
  readonly minify?: boolean;
  readonly bunExecutable?: string;
}

/**
 * Compile `@supacloud/compiler`'s CLI into a standalone `supacloudc` native Bun binary
 * (`--compile --bytecode --trim --format=esm`) for sub-20ms cold-start CLI invocations.
 */
export function compileSupacloudCompilerBinary(
  options: SupacloudCompilerBinaryOptions,
): Promise<StandaloneBunBinaryArtifact> {
  const requestedMode = (options as { readonly mode?: string }).mode ?? "bytecode";
  if (requestedMode !== "bytecode") {
    return Promise.reject(
      new Error(
        `compileSupacloudCompilerBinary supports only mode="bytecode" (received ${JSON.stringify(requestedMode)}); supacloudc retains build-time dynamic config/schema loading, while mode="aot" is reserved for zero-eval application and function artifacts.`,
      ),
    );
  }
  const defaultEntry = existsSync(resolve(import.meta.dir, "cli.ts"))
    ? resolve(import.meta.dir, "cli.ts")
    : resolve(import.meta.dir, "cli.js");
  const entrypoint = options.cliEntrypoint ? resolve(options.cliEntrypoint) : defaultEntry;
  return compileStandaloneBunBinary({
    entrypoint,
    outfile: options.outfile,
    cwd: dirname(entrypoint),
    mode: "bytecode",
    ...(options.target !== undefined ? { target: options.target } : {}),
    ...(options.trim !== undefined ? { trim: options.trim } : {}),
    ...(options.minify !== undefined ? { minify: options.minify } : {}),
    ...(options.bunExecutable !== undefined ? { bunExecutable: options.bunExecutable } : {}),
  });
}
