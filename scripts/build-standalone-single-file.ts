#!/usr/bin/env bun
/**
 * Builds the single-file SupaCloud Standalone executable (`dist/supacloud`)
 * with an embedded compiled BunJS Edge Function runtime (`SCR1` Zstd payload inside `.rodata`),
 * plus optional `postrust` and `postgres` (`--postrust-bin`, `--postgres-dir`).
 *
 * Because the `SCR1` bundle is embedded at Rust compile time via `crates/standalone/build.rs`
 * (`SUPACLOUD_EMBED_RUNTIME_BUNDLE`), the resulting binary carries a valid native Mach-O
 * `LC_CODE_SIGNATURE` on macOS Apple Silicon and survives `strip = true` across all platforms.
 */
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

function argVal(flag: string): string | undefined {
  const eq = `${flag}=`;
  const inline = Bun.argv.find((a) => a.startsWith(eq));
  if (inline) return inline.slice(eq.length);
  const idx = Bun.argv.indexOf(flag);
  return idx >= 0 ? Bun.argv[idx + 1] : undefined;
}

function runChecked(cmd: string[], cwd: string, env?: NodeJS.ProcessEnv): void {
  const res = Bun.spawnSync(cmd, {
    cwd,
    env: { ...process.env, ...env },
    stdout: "inherit",
    stderr: "inherit",
  });
  if (res.exitCode !== 0) {
    throw new Error(`Command failed (${res.exitCode}): ${cmd.join(" ")}`);
  }
}

const repoRoot = resolve(import.meta.dir, "..");
const cratesDir = join(repoRoot, "crates");
const isWin = process.platform === "win32";
const exeExt = isWin ? ".exe" : "";
const outPath = resolve(
  repoRoot,
  argVal("--out") ?? join("dist", `supacloud${exeExt}`),
);
const targetPresets: Record<string, { bunTarget: string; rustTarget: string }> = {
  "linux-x64": { bunTarget: "bun-linux-x64", rustTarget: "x86_64-unknown-linux-gnu" },
  "linux-arm64": { bunTarget: "bun-linux-arm64", rustTarget: "aarch64-unknown-linux-gnu" },
  "darwin-arm64": { bunTarget: "bun-darwin-arm64", rustTarget: "aarch64-apple-darwin" },
  "darwin-x64": { bunTarget: "bun-darwin-x64", rustTarget: "x86_64-apple-darwin" },
};
const targetName = argVal("--target");
const targetPreset = targetName ? targetPresets[targetName] : undefined;
if (targetName && !targetPreset) {
  throw new Error(
    `Unknown --target '${targetName}' (supported: ${Object.keys(targetPresets).join(", ")})`,
  );
}
const bunTarget = argVal("--bun-target") ?? targetPreset?.bunTarget;
const rustTarget = argVal("--rust-target") ?? targetPreset?.rustTarget;
const postrustBin = argVal("--postrust-bin");
const postgresDir = argVal("--postgres-dir");
const zstdLevel = argVal("--zstd-level") ?? "9";

const workDir = mkdtempSync(join(tmpdir(), "supacloud-single-build-"));

try {
  // 1. Compile the self-contained BunJS Edge Function Worker (`standalone-worker.ts`)
  const workerEntry = join(repoRoot, "packages", "edge-runtime", "standalone-worker.ts");
  const compiledWorker = join(workDir, `supacloud-standalone-worker${exeExt}`);
  const bunBuildCmd = [
    process.execPath,
    "build",
    workerEntry,
    "--compile",
    "--bytecode",
    "--minify",
    "--outfile",
    compiledWorker,
  ];
  if (bunTarget) {
    bunBuildCmd.push("--target", bunTarget);
  }
  console.log("[1/4] Compiling standalone BunJS Edge Worker runtime...");
  runChecked(bunBuildCmd, repoRoot);

  // 2. Build the host packer tool (`supacloud-standalone` without embedded bundle)
  console.log("[2/4] Building host SCR1 runtime packer...");
  runChecked(
    ["cargo", "build", "--release", "-p", "supacloud-standalone"],
    cratesDir,
    { SUPACLOUD_EMBED_RUNTIME_BUNDLE: "" },
  );
  const hostPacker = join(cratesDir, "target", "release", `supacloud-standalone${exeExt}`);

  // 3. Pack compiled BunJS worker (+ optional postrust / postgres) into Zstd SCR1 payload
  const bundlePath = join(workDir, "embedded_runtime.scr1");
  const packCmd = [
    hostPacker,
    "pack",
    "--worker-bin",
    compiledWorker,
    "--zstd-level",
    zstdLevel,
    "--bundle-out",
    bundlePath,
  ];
  if (postrustBin) {
    if (!existsSync(postrustBin)) throw new Error(`--postrust-bin not found: ${postrustBin}`);
    packCmd.push("--postrust-bin", resolve(postrustBin));
  }
  if (postgresDir) {
    if (!existsSync(postgresDir)) throw new Error(`--postgres-dir not found: ${postgresDir}`);
    packCmd.push("--postgres-dir", resolve(postgresDir));
  }
  console.log("[3/4] Packing Zstd SCR1 embedded runtime archive...");
  runChecked(packCmd, repoRoot);

  // 4. Re-link final single-file Rust binary with SCR1 embedded in `.rodata`
  const finalBuildCmd = ["cargo", "build", "--release", "-p", "supacloud-standalone"];
  if (rustTarget) {
    finalBuildCmd.push("--target", rustTarget);
  }
  console.log("[4/4] Linking final self-contained single-file SupaCloud binary...");
  runChecked(finalBuildCmd, cratesDir, {
    SUPACLOUD_EMBED_RUNTIME_BUNDLE: bundlePath,
  });

  const builtBin = rustTarget
    ? join(cratesDir, "target", rustTarget, "release", `supacloud-standalone${exeExt}`)
    : join(cratesDir, "target", "release", `supacloud-standalone${exeExt}`);

  mkdirSync(dirname(outPath), { recursive: true });
  copyFileSync(builtBin, outPath);
  const sha = createHash("sha256").update(readFileSync(outPath)).digest("hex");
  const sizeMiB = (readFileSync(outPath).byteLength / (1024 * 1024)).toFixed(2);
  console.log(
    JSON.stringify(
      {
        ok: true,
        output: outPath,
        sizeMiB: Number(sizeMiB),
        sha256: sha,
        embeddedBunWorker: true,
        embeddedPostrust: Boolean(postrustBin),
        embeddedPostgres: Boolean(postgresDir),
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
