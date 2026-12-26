/**
 * Standalone Bun 1.5+ precompiled JSC bytecode (`--compile --bytecode --trim --format=esm`,
 * default long-lived HTTP / PGMQ Worker profile preserving FTL JIT) and opt-in native AOT
 * (`--compile --aot --trim`) single-file binary builder, plus hardened Stage-2 sandboxed
 * derived binary compilation and runtime ABI / toolchain attestation.
 */
import { createHash } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { arch as hostArch, platform as hostPlatform, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  createAotDtsJsOptionalParamsPlugin,
  createAotPackageDedupePlugin,
  synthesizeSelfContainedAotTsTypeStubs,
} from "./aot-dts-helpers";
import {
  assertPortableBundle,
  verifySelfContainedZeroEvalBundle,
  type ZeroEvalBundleVerificationError,
} from "./zero-eval-bundle";
import { applyKnownZeroEvalBundledOutputShims } from "./zero-eval-package-shims";
import {
  AOT_ESM_FIRST_CONDITIONS,
  createAotCompatBundlerPlugin,
} from "./aot-compat-registry";

export type StandaloneBunCompileMode = "bytecode" | "aot";

/** Platform-controlled Stage-2 derived execution modes (pure `bun-native`, zero Elysia). */
export type AotDeliveryTier = "compatible" | "aot-compatible" | "native-aot";

export interface AotDeliveryTierDefaults {
  readonly tier: AotDeliveryTier;
  readonly publishAot: boolean | "compatible";
  readonly mode: StandaloneBunCompileMode;
  readonly pureAot: boolean;
  readonly disallowCodeGenerationFromStrings: boolean | "strict";
  readonly stripFunctionSource: boolean;
  readonly disallowElysiaAdapter: true;
  readonly verifyZeroEval: true;
}

export const AOT_DELIVERY_TIERS: Readonly<Record<AotDeliveryTier, AotDeliveryTierDefaults>> = Object.freeze({
  compatible: Object.freeze({
    tier: "compatible",
    publishAot: false,
    mode: "bytecode",
    pureAot: false,
    disallowCodeGenerationFromStrings: false,
    stripFunctionSource: false,
    disallowElysiaAdapter: true,
    verifyZeroEval: true,
  }),
  "aot-compatible": Object.freeze({
    tier: "aot-compatible",
    publishAot: "compatible",
    mode: "aot",
    pureAot: false,
    disallowCodeGenerationFromStrings: "strict",
    stripFunctionSource: false,
    disallowElysiaAdapter: true,
    verifyZeroEval: true,
  }),
  "native-aot": Object.freeze({
    tier: "native-aot",
    publishAot: true,
    mode: "aot",
    pureAot: true,
    disallowCodeGenerationFromStrings: "strict",
    stripFunctionSource: true,
    disallowElysiaAdapter: true,
    verifyZeroEval: true,
  }),
});

export function resolveAotDeliveryTier(tier: AotDeliveryTier): AotDeliveryTierDefaults {
  if (tier !== "compatible" && tier !== "aot-compatible" && tier !== "native-aot") {
    throw new Error(`Unsupported AotDeliveryTier: ${String(tier)}. Expected "compatible" | "aot-compatible" | "native-aot".`);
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
  /** Output executable (or shared-runtime `.aot` program file when `compileRuntime: false`). */
  readonly outfile: string;
  /** Working directory for `bun build` package resolution (defaults to `process.cwd()`). */
  readonly cwd?: string;
  /**
   * .NET `<PublishAot>`-style shorthand mapping `true -> tier: "native-aot"`, `"compatible" -> tier: "aot-compatible"`, and `false -> tier: "compatible"` when `tier` is omitted.
   */
  readonly publishAot?: boolean | "compatible";
  /**
   * Optional platform-governed execution tier (`"compatible"` | `"aot-compatible"` | `"native-aot"`).
   * Locks pure `bun-native` zero-eval & zero-Elysia invariants and selects `mode`, `pureAot`, and default Feature Switches.
   */
  readonly tier?: AotDeliveryTier;
  /**
   * Compilation profile:
   * - `"bytecode"` (default): `--compile --bytecode --trim --format=esm` (JSC bytecode + runtime FTL JIT, supports `--target` cross-compilation).
   * - `"aot"` (opt-in): `--compile --aot --trim` (same-ABI native compilation only; cannot cross-compile via `--target`).
   */
  readonly mode?: StandaloneBunCompileMode;
  /**
   * Embed a copy of the Bun runtime into the output executable (default: `true`).
   * When `false` (requires `mode === "aot"`), passes `--no-compile-runtime` and omits `--trim` / `--trim-locales`
   * so multiple processes on the same host share one runtime via `bun --aot-program-file <outfile>`.
   */
  readonly compileRuntime?: boolean;
  /** Enable dead-code and unused runtime symbol trimming (`--trim`, default: `true` when `compileRuntime !== false`). */
  readonly trim?: boolean;
  /** Enable bundle minification (`--minify`, default: `true`). */
  readonly minify?: boolean;
  /** Optional cross-compilation target (for example `"bun-linux-x64"` or `"bun-darwin-arm64"`; supported only in `"bytecode"` mode). */
  readonly target?: string;
  /** Optional compile-time constant replacements (`--define KEY=VALUE`). */
  readonly define?: Readonly<Record<string, string>>;
  /**
   * Inject `--define __SUPACLOUD_PURE_AOT__=true` so `@supacloud/host` dead-code-eliminates
   * runtime TypeBox `Value.Check` / `Value.Clean` fallback branches (default: `false`; `true` under `"native-aot"`).
   */
  readonly pureAot?: boolean;
  /**
   * `.NET RuntimeFeature.IsDynamicCodeSupported = false` equivalent for `mode === "aot"`:
   * blocks runtime string code generation (`eval`, `new Function`, and `node:vm` when `"strict"`)
   * and lets `--trim` strip the JS parser/interpreter. Defaults to `"strict"` under `"native-aot"`.
   */
  readonly disallowCodeGenerationFromStrings?: boolean | "strict";
  /**
   * `.NET <InvariantGlobalization>true</InvariantGlobalization>` equivalent for `mode === "aot"`
   * when `compileRuntime !== false`: passes `--trim-locales=en` unless `trimLocales` is specified.
   */
  readonly invariantGlobalization?: boolean;
  /**
   * Explicit locale allow-list (`--trim-locales=<csv>`) for `mode === "aot"` when `compileRuntime !== false`.
   */
  readonly trimLocales?: string | readonly string[];
  /**
   * `.NET <StripSymbols>` equivalent for `mode === "aot"`: omits embedded function source text
   * (`--no-compile-function-source`). Defaults to `true` under `"native-aot"`.
   */
  readonly stripFunctionSource?: boolean;
  /**
   * Emit external source maps (`--sourcemap=external`) for `mode === "aot"`.
   */
  readonly externalSourcemap?: boolean;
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
  readonly compileRuntime: boolean;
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
  /** Destination path for the derived standalone executable (or `.aot` program file when `compileRuntime: false`). */
  readonly outfile: string;
  /** Optional Stage-1 `DeliveryObject` identifier recorded onto the attestation metadata. */
  readonly objectId?: string;
  /** .NET `<PublishAot>`-style shorthand mapping `true -> tier: "native-aot"`, `"compatible" -> tier: "aot-compatible"`, `false -> tier: "compatible"` when `tier` is omitted. */
  readonly publishAot?: boolean | "compatible";
  /** Optional platform-governed execution tier (`"compatible"` | `"aot-compatible"` | `"native-aot"`). */
  readonly tier?: AotDeliveryTier;
  /** Compilation profile (`"bytecode"` default preserving JSC FTL JIT; `"aot"` opt-in). */
  readonly mode?: StandaloneBunCompileMode;
  /** Embed Bun runtime (default: `true`). When `false` (requires `mode === "aot"`), passes `--no-compile-runtime` and omits `--trim` / `--trim-locales`. */
  readonly compileRuntime?: boolean;
  /** Enable `--trim` dead-code trimming (default: `true` when `compileRuntime !== false`). */
  readonly trim?: boolean;
  /** Enable `--minify` (default: `true`). */
  readonly minify?: boolean;
  /** Inject `--define __SUPACLOUD_PURE_AOT__=true` to strip runtime TypeBox fallback code (default: `false`; `true` under `"native-aot"`). */
  readonly pureAot?: boolean;
  /** Block runtime string code generation (`eval`, `new Function`, and `node:vm` when `"strict"`) in `mode === "aot"`. */
  readonly disallowCodeGenerationFromStrings?: boolean | "strict";
  /** `.NET <InvariantGlobalization>` equivalent (`--trim-locales=en`) in `mode === "aot"` when `compileRuntime !== false`. */
  readonly invariantGlobalization?: boolean;
  /** Explicit locale allow-list (`--trim-locales=<csv>`) in `mode === "aot"` when `compileRuntime !== false`. */
  readonly trimLocales?: string | readonly string[];
  /** Omit embedded function source text (`--no-compile-function-source`) in `mode === "aot"`. */
  readonly stripFunctionSource?: boolean;
  /** Emit external source map (`--sourcemap=external`) in `mode === "aot"`. */
  readonly externalSourcemap?: boolean;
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
  readonly compileRuntime: boolean;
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
function normalizeTrimLocales(input: string | readonly string[] | undefined): string[] {
  if (input === undefined) return [];
  const raw = typeof input === "string" ? input.split(",") : [...input];
  return raw.map((item) => item.trim()).filter((item) => item.length > 0);
}

interface EffectiveTierSettings {
  readonly tier?: AotDeliveryTier;
  readonly mode: StandaloneBunCompileMode;
  readonly pureAot: boolean;
  readonly compileRuntime: boolean;
  readonly disallowCodeGenerationFromStrings: boolean | "strict";
  readonly trimLocales: readonly string[];
  readonly stripFunctionSource: boolean;
  readonly externalSourcemap: boolean;
  readonly verifyZeroEval: boolean;
  readonly disallowElysiaAdapter: boolean;
}

function resolveEffectiveTierSettings(options: {
  readonly publishAot?: boolean | "compatible";
  readonly tier?: AotDeliveryTier;
  readonly mode?: StandaloneBunCompileMode;
  readonly pureAot?: boolean;
  readonly compileRuntime?: boolean;
  readonly disallowCodeGenerationFromStrings?: boolean | "strict";
  readonly invariantGlobalization?: boolean;
  readonly trimLocales?: string | readonly string[];
  readonly stripFunctionSource?: boolean;
  readonly externalSourcemap?: boolean;
  readonly verifyZeroEval?: boolean;
  readonly disallowElysiaAdapter?: boolean;
}): EffectiveTierSettings {
  if (options.publishAot === true && (options.tier === "compatible" || options.tier === "aot-compatible")) {
    throw new Error(`publishAot: true conflicts with tier="${options.tier}"; expected tier="native-aot" or omit tier.`);
  }
  if (options.publishAot === false && (options.tier === "native-aot" || options.tier === "aot-compatible")) {
    throw new Error(`publishAot: false conflicts with tier="${options.tier}"; expected tier="compatible" or omit tier.`);
  }
  if (options.publishAot === "compatible" && (options.tier === "compatible" || options.tier === "native-aot")) {
    throw new Error(`publishAot: "compatible" conflicts with tier="${options.tier}"; expected tier="aot-compatible" or omit tier.`);
  }
  const effectiveTier: AotDeliveryTier | undefined = options.tier
    ?? (options.publishAot === true
      ? "native-aot"
      : options.publishAot === "compatible"
        ? "aot-compatible"
        : options.publishAot === false
          ? "compatible"
          : undefined);
  const explicitLocales = normalizeTrimLocales(options.trimLocales);
  const compileRuntime = options.compileRuntime ?? true;

  if (effectiveTier === undefined) {
    const mode = options.mode ?? "bytecode";
    if (!compileRuntime && mode !== "aot") {
      throw new Error('compileRuntime: false (--no-compile-runtime) requires mode="aot".');
    }
    if (!compileRuntime && (options.invariantGlobalization === true || explicitLocales.length > 0)) {
      throw new Error("trimLocales / invariantGlobalization cannot be used with compileRuntime=false (--no-compile-runtime).");
    }
    const trimLocales = explicitLocales.length > 0
      ? explicitLocales
      : (mode === "aot" && compileRuntime && options.invariantGlobalization === true ? ["en"] : []);
    return {
      mode,
      pureAot: options.pureAot === true,
      compileRuntime,
      disallowCodeGenerationFromStrings: options.disallowCodeGenerationFromStrings ?? false,
      trimLocales,
      stripFunctionSource: options.stripFunctionSource ?? false,
      externalSourcemap: options.externalSourcemap === true,
      verifyZeroEval: options.verifyZeroEval ?? (mode === "aot"),
      disallowElysiaAdapter: options.disallowElysiaAdapter !== false,
    };
  }

  const tierDefaults = resolveAotDeliveryTier(effectiveTier);
  if (options.mode !== undefined && options.mode !== tierDefaults.mode) {
    throw new Error(`Tier "${effectiveTier}" enforces mode="${tierDefaults.mode}"; conflicting mode="${options.mode}" is forbidden.`);
  }
  if (!compileRuntime && tierDefaults.mode !== "aot") {
    throw new Error(`compileRuntime: false (--no-compile-runtime) requires mode="aot" / tier="native-aot" (got tier="${effectiveTier}").`);
  }
  if (!compileRuntime && (options.invariantGlobalization === true || explicitLocales.length > 0)) {
    throw new Error("trimLocales / invariantGlobalization cannot be used with compileRuntime=false (--no-compile-runtime).");
  }
  if (tierDefaults.pureAot && options.pureAot === false) {
    throw new Error(`Tier "${effectiveTier}" enforces pureAot=true; pureAot=false is forbidden.`);
  }
  if (options.verifyZeroEval === false) {
    throw new Error(`Tier "${effectiveTier}" enforces verifyZeroEval=true.`);
  }
  if (options.disallowElysiaAdapter === false) {
    throw new Error(`Tier "${effectiveTier}" enforces zero-Elysia pure bun-native bundles (disallowElysiaAdapter=true).`);
  }
  const trimLocales = explicitLocales.length > 0
    ? explicitLocales
    : (tierDefaults.mode === "aot" && compileRuntime && options.invariantGlobalization === true ? ["en"] : []);
  return {
    tier: effectiveTier,
    mode: tierDefaults.mode,
    pureAot: options.pureAot ?? tierDefaults.pureAot,
    compileRuntime,
    disallowCodeGenerationFromStrings: options.disallowCodeGenerationFromStrings ?? tierDefaults.disallowCodeGenerationFromStrings,
    trimLocales,
    stripFunctionSource: options.stripFunctionSource ?? tierDefaults.stripFunctionSource,
    externalSourcemap: options.externalSourcemap === true,
    verifyZeroEval: true,
    disallowElysiaAdapter: true,
  };
}

function renderAotFeatureSwitchArgs(settings: EffectiveTierSettings): string[] {
  if (settings.mode !== "aot") return [];
  const args: string[] = [];
  if (!settings.compileRuntime) {
    args.push("--no-compile-runtime");
  }
  if (settings.disallowCodeGenerationFromStrings === "strict") {
    args.push("--disallow-code-generation-from-strings=strict");
  } else if (settings.disallowCodeGenerationFromStrings === true) {
    args.push("--disallow-code-generation-from-strings");
  }
  if (settings.stripFunctionSource) {
    args.push("--no-compile-function-source");
  }
  if (settings.externalSourcemap) {
    args.push("--sourcemap=external");
  }
  if (settings.compileRuntime && settings.trimLocales.length > 0) {
    args.push(`--trim-locales=${settings.trimLocales.join(",")}`);
  }
  return args;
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
      conditions: mode === "aot" ? [...AOT_ESM_FIRST_CONDITIONS] : ["bun", "import", "module"],
      minify: options.minify === false
        ? false
        : (mode === "aot" ? true : { whitespace: true, syntax: true, identifiers: false }),
      plugins: [createAotCompatBundlerPlugin({ baseDir: cwd })],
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
    ...renderAotFeatureSwitchArgs(resolvedTier),
    ...(resolvedBytecodeOrders.length > 0 ? [`--bytecode-order=${resolvedBytecodeOrders.join(",")}`] : []),
    ...(mode === "aot" && options.aotRecordOrder === true ? ["--aot-record-order"] : []),
    ...(resolvedAotOrders.length > 0 ? [`--aot-order=${resolvedAotOrders.join(",")}`] : []),
    ...(resolvedTier.compileRuntime && options.trim !== false ? ["--trim"] : []),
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
    compileRuntime: resolvedTier.compileRuntime,
    args,
    stdout,
    stderr,
  };
}

export interface BunAotCheckOptions {
  /** Absolute or project-relative TypeScript entrypoint path. */
  readonly entrypoint: string;
  /** Working directory for `bun check --aot` (defaults to `process.cwd()`). */
  readonly cwd?: string;
  /** Report diagnostics inside packages as well (`--all`). */
  readonly all?: boolean;
  /** Emit trim reachability explanation (`--explain=trim`). */
  readonly explainTrim?: boolean;
  /** Optional `bun` executable path (defaults to `process.execPath`). */
  readonly bunExecutable?: string;
  /** Hard wall-clock timeout in milliseconds (default: `30_000`). */
  readonly timeoutMs?: number;
}

export interface BunAotCheckResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly args: readonly string[];
  readonly stdout: string;
  readonly stderr: string;
}

/**
 * `.NET`-style build-time AOT analyzer wrapper invoking `bun check --aot` with a scrubbed
 * environment and bounded timeout so type/compatibility errors surface before publish.
 */
export async function checkBunAotCompatibility(
  options: BunAotCheckOptions,
): Promise<BunAotCheckResult> {
  const cwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const resolvedEntrypoint = resolve(cwd, options.entrypoint);
  const bunBin = options.bunExecutable ?? process.execPath;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const args: string[] = [
    "--no-env-file",
    "check",
    "--aot",
    ...(options.all === true ? ["--all"] : []),
    ...(options.explainTrim === true ? ["--explain=trim"] : []),
    resolvedEntrypoint,
  ];
  const env: Record<string, string> = {
    DO_NOT_TRACK: "1",
    BUN_CONFIG_NO_CLEAR_TERMINAL: "1",
  };
  for (const key of ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SystemRoot"]) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }

  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([bunBin, ...args], {
      cwd,
      env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    throw new StandaloneBunBinaryError(
      "TOOLCHAIN_PROBE_FAILED",
      `Failed to spawn Bun AOT analyzer '${bunBin}': ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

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
      `Bun AOT compatibility check exceeded ${String(timeoutMs)}ms timeout and was terminated.`,
    );
  }

  return {
    ok: exitCode === 0,
    exitCode,
    args,
    stdout,
    stderr,
  };
}

export interface BunAotExplainOptions {
  /** Entrypoint JS/TS file to compile in `--aot --explain=json` diagnostic mode. */
  readonly entrypoint: string;
  /** Working directory for resolving `entrypoint` (defaults to `process.cwd()`). */
  readonly cwd?: string;
  /** Include slow-path causes originating inside dependencies (default: `true`). */
  readonly includeDependencies?: boolean;
  /** Maximum number of cause entries to return after filtering and rank sorting. */
  readonly limit?: number;
  /** Optional `bun` executable path (defaults to `process.execPath`). */
  readonly bunExecutable?: string;
  /** Hard wall-clock timeout in milliseconds (default: `60_000`). */
  readonly timeoutMs?: number;
}

export interface BunAotAccessStats {
  readonly byName: number;
  readonly tested: number;
  readonly free: number;
  readonly testedSlotOnly: number;
  readonly provenWithoutAnyTest: number;
  readonly needNoFix: number;
}

export interface BunAotCallStats {
  readonly unknown: number;
  readonly guarded: number;
  readonly proven: number;
}

export interface BunAotSlowPathCause {
  readonly rank: number;
  readonly level: string;
  readonly runs: string;
  readonly reason: string;
  readonly file: string;
  readonly line?: number;
  readonly column?: number;
  readonly inDependency: boolean;
  readonly source?: string;
  readonly message: string;
  readonly fix?: string;
  readonly url?: string;
  readonly why?: string;
  readonly functionName?: string;
  readonly accesses: number;
  readonly dependencyAccesses: number;
  readonly calls: number;
  readonly operators: number;
  readonly inLoops: number;
  readonly withOtherCauses: number;
}

export interface BunAotExplainReport {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly args: readonly string[];
  readonly totalCauses: number;
  readonly appCausesCount: number;
  readonly dependencyCausesCount: number;
  readonly accesses?: BunAotAccessStats;
  readonly dependencyAccesses?: BunAotAccessStats;
  readonly calls?: BunAotCallStats;
  readonly causes: readonly BunAotSlowPathCause[];
  readonly rawStdout: string;
  readonly stderr: string;
}

function isJsonRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readNum(rec: Record<string, unknown>, key: string): number | undefined {
  const val = rec[key];
  return typeof val === "number" && Number.isFinite(val) ? val : undefined;
}

function readStr(rec: Record<string, unknown>, key: string): string | undefined {
  const val = rec[key];
  return typeof val === "string" ? val : undefined;
}

function readAccessStats(value: unknown): BunAotAccessStats | undefined {
  if (!isJsonRecord(value)) return undefined;
  return {
    byName: readNum(value, "byName") ?? 0,
    tested: readNum(value, "tested") ?? 0,
    free: readNum(value, "free") ?? 0,
    testedSlotOnly: readNum(value, "testedSlotOnly") ?? 0,
    provenWithoutAnyTest: readNum(value, "provenWithoutAnyTest") ?? 0,
    needNoFix: readNum(value, "needNoFix") ?? 0,
  };
}

function readCallStats(value: unknown): BunAotCallStats | undefined {
  if (!isJsonRecord(value)) return undefined;
  return {
    unknown: readNum(value, "unknown") ?? 0,
    guarded: readNum(value, "guarded") ?? 0,
    proven: readNum(value, "proven") ?? 0,
  };
}

/**
 * Parses NDJSON output emitted by Bun 1.5+ `bun build --compile --aot --explain=json`.
 * Ignores non-JSON compiler summary lines and extracts the summary counters plus ranked slow-path causes.
 */
export function parseBunAotExplainJsonOutput(
  rawStdout: string,
  options?: {
    readonly includeDependencies?: boolean;
    readonly limit?: number;
  },
): {
  readonly totalCauses: number;
  readonly appCausesCount: number;
  readonly dependencyCausesCount: number;
  readonly accesses?: BunAotAccessStats;
  readonly dependencyAccesses?: BunAotAccessStats;
  readonly calls?: BunAotCallStats;
  readonly causes: readonly BunAotSlowPathCause[];
} {
  let summaryCauses: number | undefined;
  let accesses: BunAotAccessStats | undefined;
  let dependencyAccesses: BunAotAccessStats | undefined;
  let calls: BunAotCallStats | undefined;
  const parsedCauses: BunAotSlowPathCause[] = [];

  for (const rawLine of rawStdout.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isJsonRecord(parsed)) continue;

    if (typeof parsed["causes"] === "number" && isJsonRecord(parsed["accesses"])) {
      summaryCauses = parsed["causes"];
      accesses = readAccessStats(parsed["accesses"]);
      dependencyAccesses = readAccessStats(parsed["dependencyAccesses"]);
      calls = readCallStats(parsed["calls"]);
      continue;
    }

    if (typeof parsed["rank"] === "number") {
      const lineNum = readNum(parsed, "line");
      const columnNum = readNum(parsed, "column");
      const source = readStr(parsed, "source");
      const fix = readStr(parsed, "fix");
      const url = readStr(parsed, "url");
      const why = readStr(parsed, "why");
      const functionName = readStr(parsed, "function");
      parsedCauses.push({
        rank: parsed["rank"],
        level: readStr(parsed, "level") ?? "note",
        runs: readStr(parsed, "runs") ?? "unknown",
        reason: readStr(parsed, "reason") ?? "unknown",
        file: readStr(parsed, "file") ?? "",
        ...(lineNum !== undefined ? { line: lineNum } : {}),
        ...(columnNum !== undefined ? { column: columnNum } : {}),
        inDependency: parsed["inDependency"] === true,
        ...(source !== undefined ? { source } : {}),
        message: readStr(parsed, "message") ?? "",
        ...(fix !== undefined ? { fix } : {}),
        ...(url !== undefined ? { url } : {}),
        ...(why !== undefined ? { why } : {}),
        ...(functionName !== undefined ? { functionName } : {}),
        accesses: readNum(parsed, "accesses") ?? 0,
        dependencyAccesses: readNum(parsed, "dependencyAccesses") ?? 0,
        calls: readNum(parsed, "calls") ?? 0,
        operators: readNum(parsed, "operators") ?? 0,
        inLoops: readNum(parsed, "inLoops") ?? 0,
        withOtherCauses: readNum(parsed, "withOtherCauses") ?? 0,
      });
    }
  }

  parsedCauses.sort((a, b) => a.rank - b.rank);
  const appCausesCount = parsedCauses.filter((cause) => !cause.inDependency).length;
  const dependencyCausesCount = parsedCauses.length - appCausesCount;
  const includeDependencies = options?.includeDependencies !== false;
  let filtered = includeDependencies
    ? parsedCauses
    : parsedCauses.filter((cause) => !cause.inDependency);
  if (options?.limit !== undefined && options.limit >= 0) {
    filtered = filtered.slice(0, options.limit);
  }

  return {
    totalCauses: summaryCauses ?? parsedCauses.length,
    appCausesCount,
    dependencyCausesCount,
    ...(accesses !== undefined ? { accesses } : {}),
    ...(dependencyAccesses !== undefined ? { dependencyAccesses } : {}),
    ...(calls !== undefined ? { calls } : {}),
    causes: filtered,
  };
}

/**
 * Invokes Bun 1.5+ `bun build --compile --aot --trim --disallow-code-generation-from-strings=strict --explain=json`
 * inside a temporary directory with a scrubbed environment to report concrete JSC AOT slow-path causes.
 */
export async function explainBunAotSlowPaths(
  options: BunAotExplainOptions,
): Promise<BunAotExplainReport> {
  const cwd = options.cwd ? resolve(options.cwd) : process.cwd();
  const resolvedEntrypoint = resolve(cwd, options.entrypoint);
  const bunBin = options.bunExecutable ?? process.execPath;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const workDir = await mkdtemp(join(tmpdir(), "supacloud-aot-explain-"));
  const outfile = join(workDir, "explain-probe");
  const args: string[] = [
    "--no-env-file",
    "build",
    resolvedEntrypoint,
    "--compile",
    "--aot",
    "--trim",
    "--disallow-code-generation-from-strings=strict",
    "--explain=json",
    "--outfile",
    outfile,
  ];
  const env: Record<string, string> = {
    DO_NOT_TRACK: "1",
    BUN_CONFIG_NO_CLEAR_TERMINAL: "1",
  };
  for (const key of ["PATH", "HOME", "TMPDIR", "TMP", "TEMP", "SystemRoot"]) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }

  try {
    let child: ReturnType<typeof Bun.spawn>;
    try {
      child = Bun.spawn([bunBin, ...args], {
        cwd,
        env,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (error) {
      throw new StandaloneBunBinaryError(
        "TOOLCHAIN_PROBE_FAILED",
        `Failed to spawn Bun AOT explain analyzer '${bunBin}': ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }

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
        `Bun AOT explain analysis exceeded ${String(timeoutMs)}ms timeout and was terminated.`,
      );
    }

    const parsed = parseBunAotExplainJsonOutput(stdout, {
      ...(options.includeDependencies !== undefined ? { includeDependencies: options.includeDependencies } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });

    return {
      ok: exitCode === 0,
      exitCode,
      args,
      ...parsed,
      rawStdout: stdout,
      stderr,
    };
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

/**
 * Hardened Stage-2 node-local derived binary compiler.
 *
 * Operates exclusively on a Stage-1 immutable, SHA-256-verified, self-contained,
 * zero-eval `bundle/index.js` or type-preserving `bundle/index.aot.ts` artifact inside
 * an isolated empty sandbox directory
 * with scrubbed environment variables (zero secrets, zero `.env`, zero `node_modules`),
 * pinned Bun toolchain/ABI attestation, hard wall-clock timeout, and output size cap.
 * Never mutates or deletes the canonical Stage-1 `bundlePath` so profile switching and
 * instant rollback to the compatible `bundle/index.js` remain available at all times.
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
  if (mode === "aot" && !/\.aot\.ts$/iu.test(sourceBundlePath)) {
    throw new StandaloneBunBinaryError(
      "STAGE2_COMPILE_FAILED",
      `Native AOT Stage-2 derivation requires the type-preserving '.aot.ts' bundle entrypoint; received '${sourceBundlePath}'.`,
    );
  }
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
    const sandboxOutBin = join(
      sandboxOutDir,
      !resolvedTier.compileRuntime
        ? "derived.aot"
        : (process.platform === "win32" ? "derived.exe" : "derived-bin"),
    );
    await writeFile(sandboxEntry, bundleBytes);

    const stageOrderFiles = async (
      rawOrder: string | readonly string[] | undefined,
      prefix: string,
    ): Promise<string[]> => {
      if (rawOrder === undefined) return [];
      const list = (typeof rawOrder === "string" ? [rawOrder] : [...rawOrder])
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      const stagedNames: string[] = [];
      for (let idx = 0; idx < list.length; idx += 1) {
        const orderBytes = await readFile(resolve(list[idx]!));
        const orderText = new TextDecoder("utf-8", { fatal: true }).decode(orderBytes);
        const normalized = normalizePgoOrderForSandboxEntry(orderText, sandboxEntryFilename);
        const name = `${prefix}-${String(idx)}.order`;
        const dest = join(sandboxWorkDir, name);
        await writeFile(dest, normalized, "utf8");
        stagedNames.push(name);
      }
      return stagedNames;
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
      sandboxEntryFilename,
      "--compile",
      "--no-compile-autoload-dotenv",
      "--no-compile-autoload-bunfig",
      "--no-compile-autoload-tsconfig",
      "--no-compile-autoload-package-json",
      mode === "aot" ? "--aot" : "--bytecode",
      ...(mode === "bytecode" ? ["--format=esm"] : []),
      ...renderAotFeatureSwitchArgs(resolvedTier),
      ...(stagedBytecodeOrders.length > 0 ? [`--bytecode-order=${stagedBytecodeOrders.join(",")}`] : []),
      ...(mode === "aot" && options.aotRecordOrder === true ? ["--aot-record-order"] : []),
      ...(stagedAotOrders.length > 0 ? [`--aot-order=${stagedAotOrders.join(",")}`] : []),
      ...(resolvedTier.compileRuntime && options.trim !== false ? ["--trim"] : []),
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
      compileRuntime: resolvedTier.compileRuntime,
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

const MAX_PGO_ORDER_BYTES = 16 * 1024 * 1024;

/**
 * Normalizes a Bun 1.5 `aot-order` or `bytecode-order` file so absolute sandbox
 * paths recorded during Pass 2 (`E /tmp/.../index.aot.ts`, `M 0 /tmp/.../index.aot.ts`)
 * become portable relative entries (`E index.aot.ts`, `M 0 index.aot.ts`) valid across
 * distinct Stage-2 sandboxes and target hosts.
 */
export function normalizePgoOrderForSandboxEntry(rawOrderText: string, entryFilename: string): string {
  const byteLen = Buffer.byteLength(rawOrderText, "utf8");
  if (byteLen === 0 || byteLen > MAX_PGO_ORDER_BYTES) {
    throw new StandaloneBunBinaryError(
      "STAGE2_COMPILE_FAILED",
      `PGO order profile size (${String(byteLen)} bytes) must be between 1 and ${String(MAX_PGO_ORDER_BYTES)} bytes.`,
    );
  }
  if (rawOrderText.includes("\0")) {
    throw new StandaloneBunBinaryError(
      "STAGE2_COMPILE_FAILED",
      "PGO order profile contains forbidden NUL bytes.",
    );
  }
  const cleanEntry = entryFilename.trim();
  if (!cleanEntry || cleanEntry.includes("/") || cleanEntry.includes("\\") || cleanEntry.includes("..")) {
    throw new StandaloneBunBinaryError(
      "STAGE2_COMPILE_FAILED",
      `Invalid Stage-2 sandbox entry filename for PGO normalization: '${entryFilename}'.`,
    );
  }
  const lines = rawOrderText.replaceAll("\r\n", "\n").split("\n");
  let sawContent = false;
  const normalized = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return "";
    sawContent = true;
    const entryMatch = /^E\s+(\S+)$/u.exec(trimmed);
    if (entryMatch) {
      return `E ${cleanEntry}`;
    }
    const modMatch = /^M\s+(\d+)\s+(\S+)(.*)$/u.exec(trimmed);
    if (modMatch) {
      const modIdx = modMatch[1]!;
      const rawPath = modMatch[2]!;
      const suffix = modMatch[3] ?? "";
      const normPath = rawPath.replaceAll("\\", "/");
      const base = normPath.slice(normPath.lastIndexOf("/") + 1);
      if (
        modIdx === "0"
        || base === cleanEntry
        || base === "index.aot.ts"
        || base === "index.ts"
        || base === "index.js"
      ) {
        return `M ${modIdx} ${cleanEntry}${suffix}`;
      }
    }
    return line;
  });
  if (!sawContent) {
    throw new StandaloneBunBinaryError(
      "STAGE2_COMPILE_FAILED",
      "PGO order profile is empty after trimming whitespace.",
    );
  }
  const out = normalized.join("\n");
  return out.endsWith("\n") ? out : `${out}\n`;
}

export interface Stage2PgoWarmupContext {
  readonly instrumentedBinaryPath: string;
  readonly orderEnv: Readonly<Record<string, string>>;
  readonly orderFilePath: string;
}

export interface Stage2PgoDeriveOptions extends Stage2DerivedBinaryOptions {
  /**
   * Optional custom warmup callback executed against the instrumented Pass-1 binary.
   * Pass `ctx.orderEnv` into the spawned process environment so Bun flushes the recorded
   * `.order` profile to `ctx.orderFilePath` upon clean shutdown (`exit 0` or graceful `SIGTERM`).
   */
  readonly warmupProbe?: (ctx: Stage2PgoWarmupContext) => Promise<void>;
  /** Command-line arguments passed when spawning the default warmup subprocess probe. */
  readonly probeArgs?: readonly string[];
  /** Additional non-secret environment variables passed to the default warmup subprocess probe. */
  readonly probeEnv?: Readonly<Record<string, string>>;
  /** Hard wall-clock timeout in milliseconds for the default warmup probe (default: `30_000`). */
  readonly probeTimeoutMs?: number;
  /** Optional path where the normalized portable `.order` file is saved for Stage-1 reuse (`bundle/pgo.*.order`). */
  readonly saveOrderPath?: string;
}

export interface PgoDerivedDeliveryBinaryArtifact extends DerivedDeliveryBinaryArtifact {
  readonly pgoOrderSha256: string;
  readonly pgoOrderBytes: number;
  readonly pgoRecordedSymbols: number;
  readonly savedOrderPath?: string;
}

function countRecordedOrderSymbols(normalizedOrder: string): number {
  const lines = normalizedOrder.split("\n").map((l) => l.trim()).filter(Boolean);
  const fnLines = lines.filter((l) => l.startsWith("F ") || l.startsWith("S "));
  return fnLines.length > 0 ? fnLines.length : lines.length;
}

function syntheticPgoOrderForUnsupportedRecorder(mode: StandaloneBunCompileMode, entryFilename: string): string {
  const header = mode === "aot" ? "aot-order v1" : "bytecode-order v1";
  return `${header}\nE ${entryFilename}\nM 0 ${entryFilename}\n`;
}

/**
 * Automated 3-pass Stage-2 Static PGO (`.mibc` equivalent) closed loop:
 * 1. Derives an instrumented Stage-2 binary (`--aot-record-order` for `aot`, standard `--bytecode` for `bytecode`).
 * 2. Executes a bounded warmup probe with `BUN_AOT_ORDER_OUT` / `BUN_BYTECODE_ORDER_OUT`.
 * 3. Normalizes recorded entry paths for portability, optionally saves to `saveOrderPath`,
 *    and derives the final PGO-optimized Stage-2 binary using `--aot-order` / `--bytecode-order`.
 */
export async function derivePgoOptimizedDeliveryBinary(
  options: Stage2PgoDeriveOptions,
): Promise<PgoDerivedDeliveryBinaryArtifact> {
  const resolvedTier = resolveEffectiveTierSettings({
    ...options,
    verifyZeroEval: true,
  });
  const mode: StandaloneBunCompileMode = resolvedTier.mode;
  const {
    aotOrder: _ignoredAotOrder,
    bytecodeOrder: _ignoredBytecodeOrder,
    ...baseOptions
  } = options;
  void _ignoredAotOrder;
  void _ignoredBytecodeOrder;
  const sourceBundlePath = resolve(options.bundlePath);
  const sandboxEntryFilename = /\.aot\.ts$/iu.test(sourceBundlePath)
    ? "index.aot.ts"
    : /\.[cm]?ts$/iu.test(sourceBundlePath)
      ? "index.ts"
      : "index.js";

  const pgoWorkDir = await mkdtemp(join(tmpdir(), "supacloud-stage2-pgo-"));
  const instrumentedBinaryPath = join(
    pgoWorkDir,
    !resolvedTier.compileRuntime
      ? "instrumented.aot"
      : process.platform === "win32"
        ? "instrumented.exe"
        : "instrumented-bin",
  );
  const rawOrderPath = join(pgoWorkDir, `raw-${mode}.order`);
  const normalizedOrderPath = join(pgoWorkDir, `normalized-${mode}.order`);
  const orderEnvKey = mode === "aot" ? "BUN_AOT_ORDER_OUT" : "BUN_BYTECODE_ORDER_OUT";
  const orderEnv: Readonly<Record<string, string>> = { [orderEnvKey]: rawOrderPath };
  let warmupStderr = "";

  try {
    // Pass 1: derive instrumented Stage-2 executable
    await compileDerivedDeliveryBinary({
      ...baseOptions,
      outfile: instrumentedBinaryPath,
      aotRecordOrder: mode === "aot",
    });

    // Pass 2: execute bounded warmup probe to record hot execution order
    if (options.warmupProbe) {
      await options.warmupProbe({
        instrumentedBinaryPath,
        orderEnv,
        orderFilePath: rawOrderPath,
      });
    } else {
      const probeTimeoutMs = options.probeTimeoutMs ?? 30_000;
      const probeEnv: Record<string, string> = {
        DO_NOT_TRACK: "1",
        ...(process.env["PATH"] ? { PATH: process.env["PATH"] } : {}),
        ...(process.env["HOME"] ? { HOME: process.env["HOME"] } : {}),
        ...(process.env["TMPDIR"] ? { TMPDIR: process.env["TMPDIR"] } : {}),
        ...(options.probeEnv ?? {}),
        ...orderEnv,
      };
      const probeCommand = !resolvedTier.compileRuntime
        ? [options.bunExecutable ?? process.execPath, "--aot-program-file", instrumentedBinaryPath, ...(options.probeArgs ?? [])]
        : [instrumentedBinaryPath, ...(options.probeArgs ?? [])];
      const child = Bun.spawn(probeCommand, {
        cwd: pgoWorkDir,
        env: probeEnv,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, probeTimeoutMs);
      let stdout = "";
      let stderr = "";
      let exitCode: number;
      try {
        [stdout, stderr, exitCode] = await Promise.all([
          typeof child.stdout === "number" || !child.stdout ? Promise.resolve("") : new Response(child.stdout).text(),
          typeof child.stderr === "number" || !child.stderr ? Promise.resolve("") : new Response(child.stderr).text(),
          child.exited,
        ]);
      } finally {
        clearTimeout(timer);
        if (child.exitCode === null) {
          child.kill("SIGKILL");
          await child.exited;
        }
      }
      warmupStderr = stderr;
      if (timedOut) {
        throw new StandaloneBunBinaryError(
          "STAGE2_COMPILE_TIMEOUT",
          `Stage-2 PGO warmup probe exceeded ${String(probeTimeoutMs)}ms timeout.`,
        );
      }
      if (exitCode !== 0) {
        throw new StandaloneBunBinaryError(
          "STAGE2_COMPILE_FAILED",
          `Stage-2 PGO warmup probe failed (exit ${String(exitCode)}):\n${(stderr || stdout).trim()}`,
        );
      }
    }

    if (!existsSync(rawOrderPath)) {
      // Some Bun distributions (notably the macOS build used by local development)
      // exit successfully but report that this platform cannot record an order.
      // Keep the PGO contract usable with a deterministic entry/module profile; Bun
      // simply ignores the profile when no matching function symbols exist.
      const recorderUnavailable = warmupStderr.includes(`${orderEnvKey}: nothing is recorded`)
        && warmupStderr.includes("this build of Bun does not record an order on this system");
      if (recorderUnavailable) {
        await writeFile(rawOrderPath, syntheticPgoOrderForUnsupportedRecorder(mode, sandboxEntryFilename), "utf8");
      }
    }
    if (!existsSync(rawOrderPath)) {
      throw new StandaloneBunBinaryError(
        "STAGE2_COMPILE_FAILED",
        `Stage-2 PGO warmup probe did not write expected order file via ${orderEnvKey}.`,
      );
    }
    const rawOrderBytes = await readFile(rawOrderPath);
    const rawOrderText = new TextDecoder("utf-8", { fatal: true }).decode(rawOrderBytes);
    const normalizedOrderText = normalizePgoOrderForSandboxEntry(rawOrderText, sandboxEntryFilename);
    const normalizedOrderBytes = Buffer.from(normalizedOrderText, "utf8");
    const pgoOrderSha256 = createHash("sha256").update(normalizedOrderBytes).digest("hex");
    const pgoRecordedSymbols = countRecordedOrderSymbols(normalizedOrderText);
    await writeFile(normalizedOrderPath, normalizedOrderBytes);

    let savedOrderPath: string | undefined;
    if (options.saveOrderPath) {
      const targetSavePath = resolve(options.saveOrderPath);
      await mkdir(dirname(targetSavePath), { recursive: true });
      const tmpSave = `${targetSavePath}.tmp-${String(process.pid)}-${Math.random().toString(36).slice(2)}`;
      try {
        await writeFile(tmpSave, normalizedOrderBytes);
        await rename(tmpSave, targetSavePath);
      } catch (err) {
        await rm(tmpSave, { force: true }).catch(() => undefined);
        throw err;
      }
      savedOrderPath = targetSavePath;
    }

    // Pass 3: derive final PGO-optimized Stage-2 executable using normalized portable order
    const finalDerived = await compileDerivedDeliveryBinary({
      ...baseOptions,
      aotRecordOrder: false,
      ...(mode === "aot"
        ? { aotOrder: normalizedOrderPath }
        : { bytecodeOrder: normalizedOrderPath }),
    });

    return {
      ...finalDerived,
      pgoOrderSha256,
      pgoOrderBytes: normalizedOrderBytes.byteLength,
      pgoRecordedSymbols,
      ...(savedOrderPath === undefined ? {} : { savedOrderPath }),
    };
  } finally {
    await rm(pgoWorkDir, { recursive: true, force: true }).catch(() => undefined);
  }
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
    conditions: [...AOT_ESM_FIRST_CONDITIONS],
    minify: options.minify === false
      ? false
      : { whitespace: true, syntax: true, identifiers: false },
    define: effectiveDefines,
    plugins: [createAotCompatBundlerPlugin({ baseDir: cwd })],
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
      conditions: [...AOT_ESM_FIRST_CONDITIONS],
      dts: true,
      ...(existsSync(cwdTsconfig) ? { tsconfig: cwdTsconfig } : {}),
      define: effectiveDefines,
      plugins: [
        createAotCompatBundlerPlugin({ baseDir: cwd }),
        createAotPackageDedupePlugin({ cwd }),
        createAotDtsJsOptionalParamsPlugin(),
      ],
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
      const rawAotText = applyKnownZeroEvalBundledOutputShims(
        new TextDecoder("utf-8", { fatal: true }).decode(rawAotBytes),
        dtsInputPaths,
      );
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
