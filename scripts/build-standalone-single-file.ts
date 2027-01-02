#!/usr/bin/env bun
/**
 * Builds the Full-Parity Single-File SupaCloud Standalone executable (`dist/supacloud`)
 * with an embedded Zstd `SCR1` runtime archive inside `.rodata`:
 * - Compiled BunJS Edge Function + Passwordless Studio Worker (`supacloud-standalone-worker`)
 * - Optional / auto-staged Relocatable PostgreSQL 18 (`bin/postgres`, `bin/initdb`, `lib/`
 *   with SONAME symlinks & non-libc shared libs, `share/` with BKI & extensions like `pgvector`)
 * - Optional / pinned `postrust` (`v6.0.0+supacloud.2` `/rest/v1/*` + `/graphql/v1`)
 * - Optional / pinned `gotrue` (`v2.200.0` `/auth/v1/*` full GoTrue sidecar)
 *
 * Because the `SCR1` bundle is embedded at Rust compile time via `crates/standalone/build.rs`
 * (`SUPACLOUD_EMBED_RUNTIME_BUNDLE`), the resulting binary carries a valid native Mach-O
 * `LC_CODE_SIGNATURE` on macOS Apple Silicon and survives `strip = true` across all platforms.
 */
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import { arch, platform, tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";

const parsedCliArgs = parseArgs({
  args: Bun.argv.slice(2),
  strict: true,
  allowPositionals: false,
  options: {
    out: { type: "string" },
    target: { type: "string" },
    "bun-target": { type: "string" },
    "rust-target": { type: "string" },
    "zstd-level": { type: "string" },
    "postrust-bin": { type: "string" },
    "ferriskey-bin": { type: "string" },
    "gotrue-bin": { type: "string" },
    "postgres-dir": { type: "string" },
    "fetch-sidecars": { type: "boolean" },
    "build-postrust-from-source": { type: "boolean" },
    "build-ferriskey-from-source": { type: "boolean" },
    "build-gotrue-from-source": { type: "boolean" },
    "require-sidecars": { type: "boolean" },
    "auto-stage-postgres": { type: "boolean" },
    "stage-postgres": { type: "boolean" },
  },
}).values;

type StandaloneBuildStringFlag =
  | "--out"
  | "--target"
  | "--bun-target"
  | "--rust-target"
  | "--zstd-level"
  | "--postrust-bin"
  | "--ferriskey-bin"
  | "--gotrue-bin"
  | "--postgres-dir";

type StandaloneBuildBooleanFlag =
  | "--fetch-sidecars"
  | "--build-postrust-from-source"
  | "--build-ferriskey-from-source"
  | "--build-gotrue-from-source"
  | "--require-sidecars"
  | "--auto-stage-postgres"
  | "--stage-postgres";

function argVal(flag: StandaloneBuildStringFlag): string | undefined {
  const key = flag.slice(2) as keyof typeof parsedCliArgs;
  const val = parsedCliArgs[key];
  return typeof val === "string" ? val : undefined;
}

function hasFlag(flag: StandaloneBuildBooleanFlag): boolean {
  const key = flag.slice(2) as keyof typeof parsedCliArgs;
  return parsedCliArgs[key] === true;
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

function sha256File(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function parseShellVars(scriptPath: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(scriptPath)) return out;
  for (const rawLine of readFileSync(scriptPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Z0-9_]+)="([^"]*)"$/.exec(line);
    if (m && m[1] && m[2] !== undefined) {
      out[m[1]] = m[2].replace(
        /\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g,
        (_, k: string, fallback: string | undefined) => out[k] ?? fallback ?? "",
      );
    }
  }
  return out;
}

function resolveLinuxZigbuild(rustTarget: string | undefined): {
  useZigbuild: boolean;
  glibcVersion: string;
} {
  const zigMode = (process.env["SUPACLOUD_USE_ZIGBUILD"] ?? "auto").trim().toLowerCase();
  const glibcVersion = (process.env["SUPACLOUD_GLIBC_VERSION"] || "2.28").trim();
  const isLinuxGnuTarget = Boolean(
    rustTarget && /-unknown-linux-gnu(?:\.\d+\.\d+)?$/.test(rustTarget),
  );
  const hasZigToolchain = Boolean(Bun.which("cargo-zigbuild") && Bun.which("zig"));
  let useZigbuild = false;
  if (isLinuxGnuTarget) {
    if (["true", "1", "yes", "on"].includes(zigMode)) {
      if (!hasZigToolchain) {
        throw new Error(
          "SUPACLOUD_USE_ZIGBUILD=true requires both cargo-zigbuild and zig on PATH",
        );
      }
      useZigbuild = true;
    } else if (zigMode === "auto") {
      useZigbuild = hasZigToolchain;
    } else if (!["false", "0", "no", "off"].includes(zigMode)) {
      throw new Error(
        `Invalid SUPACLOUD_USE_ZIGBUILD='${zigMode}' (expected auto|true|false)`,
      );
    }
  }
  return { useZigbuild, glibcVersion };
}

function hostPresetName(): string | undefined {
  const p = platform();
  const a = arch();
  if (p === "linux" && a === "x64") return "linux-x64";
  if (p === "linux" && a === "arm64") return "linux-arm64";
  if (p === "darwin" && a === "arm64") return "darwin-arm64";
  if (p === "darwin" && a === "x64") return "darwin-x64";
  return undefined;
}

function detectHostPostgresMajor(pgDir: string): number | undefined {
  const postgresBin = join(pgDir, "bin", "postgres");
  if (!existsSync(postgresBin)) return undefined;
  const res = Bun.spawnSync([postgresBin, "--version"], { stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) return undefined;
  const out = `${new TextDecoder().decode(res.stdout)} ${new TextDecoder().decode(res.stderr)}`;
  const afterLabel = out.includes("PostgreSQL)") ? (out.split("PostgreSQL)").pop() ?? out) : out;
  const match = /\b(\d+)(?:\.\d+|beta\d*|rc\d*|alpha\d*|devel)?\b/i.exec(afterLabel);
  if (!match?.[1]) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

function discoverHostPostgresDir(): string | undefined {
  const candidates = [
    process.env["SUPACLOUD_POSTGRES_DIR"],
    "/opt/homebrew/opt/postgresql@19",
    "/opt/homebrew/opt/postgresql@18",
    "/opt/homebrew/opt/postgresql",
    "/usr/local/opt/postgresql@19",
    "/usr/local/opt/postgresql@18",
    "/usr/lib/postgresql/19",
    "/usr/lib/postgresql/18",
  ].filter((c): c is string => Boolean(c && c.trim()));

  for (const dir of candidates) {
    if (existsSync(join(dir, "bin", "postgres")) && existsSync(join(dir, "bin", "initdb"))) {
      const major = detectHostPostgresMajor(dir);
      if (major !== undefined && major >= 18) {
        return dir;
      }
    }
  }
  return undefined;
}

const CORE_GLIBC_PREFIXES = [
  "linux-vdso.so",
  "ld-linux",
  "libc.so",
  "libm.so",
  "libpthread.so",
  "libdl.so",
  "librt.so",
  "libresolv.so",
  "libgcc_s.so",
  "libstdc++.so",
];

function isCoreSystemSharedLib(fileName: string): boolean {
  return CORE_GLIBC_PREFIXES.some((p) => fileName.startsWith(p));
}

function harvestLinuxSharedDeps(elfPath: string, destLibDir: string): void {
  if (platform() !== "linux") return;
  const res = Bun.spawnSync(["ldd", elfPath], { stdout: "pipe", stderr: "ignore" });
  if (res.exitCode !== 0) return;
  const text = new TextDecoder().decode(res.stdout);
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*([^\s]+)\s*=>\s*([^\s]+)\s*\(/.exec(line);
    if (!m || !m[1] || !m[2]) continue;
    const soname = basename(m[1]);
    const resolvedPath = m[2];
    if (isCoreSystemSharedLib(soname) || !existsSync(resolvedPath)) continue;
    const targetOut = join(destLibDir, soname);
    if (!existsSync(targetOut)) {
      copyFileSync(resolvedPath, targetOut);
      chmodSync(targetOut, 0o755);
    }
  }
}

function harvestDarwinSharedDeps(machoPath: string, destLibDir: string, visited = new Set<string>()): void {
  if (platform() !== "darwin" || visited.has(machoPath)) return;
  visited.add(machoPath);
  const res = Bun.spawnSync(["otool", "-L", machoPath], { stdout: "pipe", stderr: "ignore" });
  if (res.exitCode !== 0) return;
  const text = new TextDecoder().decode(res.stdout);
  const lines = text.split(/\r?\n/).slice(1);
  for (const line of lines) {
    const m = /^\s*([^\s]+)\s+\(compatibility version/.exec(line);
    if (!m || !m[1]) continue;
    const depPath = m[1].trim();
    if (
      depPath.startsWith("/usr/lib/") ||
      depPath.startsWith("/System/") ||
      depPath.startsWith("@")
    ) {
      continue;
    }
    if (!existsSync(depPath)) continue;
    const dylibName = basename(depPath);
    const targetOut = join(destLibDir, dylibName);
    if (!existsSync(targetOut)) {
      copyFileSync(depPath, targetOut);
      chmodSync(targetOut, 0o755);
    }
    harvestDarwinSharedDeps(depPath, destLibDir, visited);
  }
}

function copyFilteredPgSubtree(srcRoot: string, curSrc: string, dstRoot: string): void {
  for (const name of readdirSync(curSrc)) {
    if (name === "pgxs" || name === "pkgconfig" || name === "doc" || name === "man" || name.endsWith(".dSYM")) {
      continue;
    }
    const fullSrc = join(curSrc, name);
    const rel = relative(srcRoot, fullSrc);
    const fullDst = join(dstRoot, rel);
    const lst = lstatSync(fullSrc);

    if (lst.isSymbolicLink()) {
      const linkTarget = readlinkSync(fullSrc);
      const absTarget = isAbsolute(linkTarget) ? linkTarget : resolve(dirname(fullSrc), linkTarget);
      if (!existsSync(absTarget)) continue;
      const targetStat = statSync(absTarget);
      if (targetStat.isDirectory()) continue;
      if (name.endsWith(".a")) continue;
      mkdirSync(dirname(fullDst), { recursive: true });
      if (!isAbsolute(linkTarget) && absTarget.startsWith(resolve(srcRoot))) {
        symlinkSync(linkTarget, fullDst);
      } else {
        copyFileSync(absTarget, fullDst);
        chmodSync(fullDst, targetStat.mode & 0o111 ? 0o755 : 0o644);
      }
      continue;
    }

    if (lst.isDirectory()) {
      copyFilteredPgSubtree(srcRoot, fullSrc, dstRoot);
    } else if (lst.isFile()) {
      if (extname(name) === ".a" || extname(name) === ".h" || extname(name) === ".bc") {
        continue;
      }
      mkdirSync(dirname(fullDst), { recursive: true });
      copyFileSync(fullSrc, fullDst);
      const execBit = rel.startsWith("bin/") || name.includes(".so") || name.endsWith(".dylib");
      chmodSync(fullDst, execBit ? 0o755 : 0o644);
    }
  }
}

/**
 * Stages a pruned, relocatable PostgreSQL tree (`bin`, `lib`, `share`) suitable for
 * `SCR1` single-file embedding (including `/usr/share/postgresql/<ver>` on Debian/Ubuntu
 * when `--prefix=/usr/lib/postgresql/<ver>` splits `share` into `/usr/share/postgresql/<ver>`).
 */
function stagePortablePostgresTree(sourcePgDir: string, stageDir: string): string {
  const major = detectHostPostgresMajor(sourcePgDir);
  if (!major || major < 18) {
    throw new Error(
      `Portable PostgreSQL staging requires PostgreSQL 18 or 19+, found '${major ?? "unknown"}' at ${sourcePgDir}`,
    );
  }
  const outPg = join(stageDir, "portable-pg");
  mkdirSync(join(outPg, "bin"), { recursive: true });
  mkdirSync(join(outPg, "lib"), { recursive: true });
  mkdirSync(join(outPg, "share"), { recursive: true });

  const darwinVisited = new Set<string>();
  for (const binName of ["postgres", "initdb", "pg_isready"]) {
    const srcBin = join(sourcePgDir, "bin", binName);
    if (existsSync(srcBin)) {
      const dstBin = join(outPg, "bin", binName);
      copyFileSync(srcBin, dstBin);
      chmodSync(dstBin, 0o755);
      harvestLinuxSharedDeps(dstBin, join(outPg, "lib"));
      harvestDarwinSharedDeps(srcBin, join(outPg, "lib"), darwinVisited);
    }
  }

  const libCandidates = [join(sourcePgDir, "lib"), "/opt/homebrew/opt/pgvector/lib"];
  const verMatch = /\/postgresql\/(\d+)\/?$/.exec(sourcePgDir);
  if (verMatch?.[1]) {
    const debLib = `/usr/lib/postgresql/${verMatch[1]}/lib`;
    if (existsSync(debLib) && !libCandidates.includes(debLib)) libCandidates.push(debLib);
  }
  for (const libSrc of libCandidates) {
    if (existsSync(libSrc)) {
      copyFilteredPgSubtree(libSrc, libSrc, join(outPg, "lib"));
    }
  }

  const shareCandidates = [join(sourcePgDir, "share"), "/opt/homebrew/opt/pgvector/share"];
  if (verMatch?.[1]) {
    const debShare = `/usr/share/postgresql/${verMatch[1]}`;
    if (existsSync(debShare)) shareCandidates.push(debShare);
  }
  for (const shareSrc of shareCandidates) {
    if (existsSync(shareSrc)) {
      copyFilteredPgSubtree(shareSrc, shareSrc, join(outPg, "share"));
    }
  }

  if (platform() === "linux") {
    for (const entry of readdirSync(join(outPg, "lib"))) {
      const p = join(outPg, "lib", entry);
      if (lstatSync(p).isFile() && entry.includes(".so")) {
        harvestLinuxSharedDeps(p, join(outPg, "lib"));
      }
    }
  } else if (platform() === "darwin") {
    const scanDarwinDir = (dir: string) => {
      if (!existsSync(dir)) return;
      for (const entry of readdirSync(dir)) {
        const p = join(dir, entry);
        const lst = lstatSync(p);
        if (lst.isDirectory()) scanDarwinDir(p);
        else if (lst.isFile() && entry.endsWith(".dylib")) {
          harvestDarwinSharedDeps(p, join(outPg, "lib"), darwinVisited);
        }
      }
    };
    scanDarwinDir(join(outPg, "lib"));
  }

  return outPg;
}

const POSTRUST_PREVIOUS_V1_BINARY_SHA256 =
  "917525d89f2fdd74ab2de9280c7066c07b6fe6216623a04f2e083ad62b144760";

function pinnedRustToolchain(repoRoot: string): string | undefined {
  const toolchainPath = join(repoRoot, "rust-toolchain.toml");
  if (!existsSync(toolchainPath)) return undefined;
  const parsed = Bun.TOML.parse(readFileSync(toolchainPath, "utf8")) as {
    toolchain?: { channel?: unknown };
  };
  const channel = parsed.toolchain?.channel;
  return typeof channel === "string" && channel.trim() ? channel.trim() : undefined;
}

function buildPatchedPostrustFromPinnedSource(
  repoRoot: string,
  postrustPins: Record<string, string>,
  rustTargetTriple: string | undefined,
  workDir: string,
): string {
  const upstreamVer = postrustPins["SUPACLOUD_POSTRUST_UPSTREAM_VERSION"] ?? "v6.0.0";
  const sourceUrl = postrustPins["SUPACLOUD_POSTRUST_SOURCE_URL"];
  const sourceSha = postrustPins["SUPACLOUD_POSTRUST_SOURCE_SHA256"];
  const patchId =
    postrustPins["SUPACLOUD_POSTRUST_PATCH_ID"] ?? "postrust-v6.0.0-graphql-type-names";
  const patchSha = postrustPins["SUPACLOUD_POSTRUST_PATCH_SHA256"];
  const unpatchedSha = postrustPins["SUPACLOUD_POSTRUST_UNPATCHED_BINARY_SHA256"];
  const features = postrustPins["SUPACLOUD_POSTRUST_FEATURES"] ?? "admin-ui,otel";
  if (!sourceUrl || !sourceSha || !patchSha) {
    throw new Error("Missing SUPACLOUD_POSTRUST_SOURCE_URL or SHA256 pins in scripts/lib/postrust_pin.sh");
  }
  const patchFile = join(repoRoot, "docs", "patches", `${patchId}.patch`);
  if (!existsSync(patchFile)) {
    throw new Error(`Missing pinned Postrust patch file in docs/patches/: ${patchFile}`);
  }
  if (sha256File(patchFile) !== patchSha.toLowerCase()) {
    throw new Error(`Pinned Postrust patch SHA-256 mismatch for ${patchId}.patch`);
  }
  const sourceArchive = join(workDir, `postrust-${upstreamVer}.tar.gz`);
  runChecked(["curl", "-fsSL", "-o", sourceArchive, sourceUrl], workDir);
  if (sha256File(sourceArchive) !== sourceSha.toLowerCase()) {
    throw new Error("Pinned Postrust upstream source archive SHA-256 mismatch");
  }
  const srcParent = join(workDir, "postrust-src");
  mkdirSync(srcParent, { recursive: true });
  runChecked(["tar", "-xzf", sourceArchive, "-C", srcParent], workDir);
  const sourceDir = join(srcParent, `postrust-${upstreamVer.replace(/^v/, "")}`);
  if (!existsSync(sourceDir)) {
    throw new Error(`Extracted Postrust source directory missing: ${sourceDir}`);
  }
  runChecked(["patch", "--batch", "--forward", "-p1", "-i", patchFile], sourceDir);

  const lockText = readFileSync(join(sourceDir, "Cargo.lock"), "utf8");
  if (!/name = "sqlx"\r?\nversion = "0\.9\.1"/u.test(lockText)) {
    throw new Error("Postrust Cargo.lock does not lock sqlx 0.9.1");
  }

  const { useZigbuild, glibcVersion } = resolveLinuxZigbuild(rustTargetTriple);
  const buildArgs = [
    "cargo",
    useZigbuild ? "zigbuild" : "build",
    "--release",
    "--locked",
    "-p",
    "postrust-server",
    "--features",
    features,
  ];
  if (rustTargetTriple) {
    const targetSpec = useZigbuild
      ? /\.\d+\.\d+$/.test(rustTargetTriple)
        ? rustTargetTriple
        : `${rustTargetTriple}.${glibcVersion}`
      : rustTargetTriple;
    buildArgs.push("--target", targetSpec);
  }
  if (useZigbuild) {
    // Prevent host GCC linker overrides from bypassing cargo-zigbuild's glibc-pinned zig cc wrapper.
    delete process.env["CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER"];
    delete process.env["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER"];
  }
  const isolatedTargetDir = join(workDir, "postrust-cargo-target");
  const buildEnv: NodeJS.ProcessEnv = { CARGO_TARGET_DIR: isolatedTargetDir };
  const toolchain = process.env["RUSTUP_TOOLCHAIN"]?.trim() || pinnedRustToolchain(repoRoot);
  if (toolchain) buildEnv["RUSTUP_TOOLCHAIN"] = toolchain;
  runChecked(buildArgs, sourceDir, buildEnv);

  const builtDirTarget = rustTargetTriple
    ? useZigbuild
      ? rustTargetTriple.replace(/\.\d+\.\d+$/, "")
      : rustTargetTriple
    : undefined;
  const built = builtDirTarget
    ? join(isolatedTargetDir, builtDirTarget, "release", "postrust")
    : join(isolatedTargetDir, "release", "postrust");
  if (!existsSync(built)) {
    throw new Error(`Built Postrust binary not found at ${built}`);
  }
  const builtSha = sha256File(built);
  if (
    (unpatchedSha && builtSha === unpatchedSha.toLowerCase()) ||
    builtSha === POSTRUST_PREVIOUS_V1_BINARY_SHA256
  ) {
    throw new Error("Built Postrust binary matches unpatched or outdated v1 digest");
  }
  chmodSync(built, 0o755);
  return built;
}

function discoverOrBuildDarwinGotrue(
  repoRoot: string,
  effectiveTarget: string,
  workDir: string,
): string | undefined {
  const envBin = process.env["SUPACLOUD_GOTRUE_BIN"]?.trim();
  if (envBin && existsSync(envBin)) return envBin;
  const pathAuth = Bun.which("gotrue") ?? Bun.which("supabase-auth");
  if (pathAuth && effectiveTarget === hostPresetName()) return pathAuth;
  if (!hasFlag("--build-gotrue-from-source")) return undefined;

  const gotruePins = parseShellVars(join(repoRoot, "scripts", "lib", "gotrue_upgrade.sh"));
  const ver = gotruePins["SUPACLOUD_GOTRUE_DEFAULT_VERSION"] ?? "v2.200.0";
  if (!Bun.which("go") || !Bun.which("gh")) {
    throw new Error("--build-gotrue-from-source requires both 'go' and 'gh' CLI on PATH");
  }
  const srcDir = join(workDir, "gotrue-src");
  runChecked(
    ["gh", "repo", "clone", "supabase/auth", srcDir, "--", "--branch", ver, "--depth", "1"],
    workDir,
  );
  const outBin = join(workDir, "gotrue");
  const goArch = effectiveTarget === "darwin-arm64" ? "arm64" : "amd64";
  runChecked(["go", "build", "-o", outBin, "."], srcDir, {
    CGO_ENABLED: "0",
    GOOS: "darwin",
    GOARCH: goArch,
  });
  chmodSync(outBin, 0o755);
  return outBin;
}

function fetchVerifiedPinnedSidecars(
  repoRoot: string,
  target: string | undefined,
  rustTargetTriple: string | undefined,
  workDir: string,
): { postrust?: string; gotrue?: string } {
  const effectiveTarget = target ?? hostPresetName();
  const result: { postrust?: string; gotrue?: string } = {};
  const postrustPins = parseShellVars(join(repoRoot, "scripts", "lib", "postrust_pin.sh"));

  const tempVer = postrustPins["SUPACLOUD_POSTRUST_TEMPORARY_VERSION"] ?? "v6.0.0+supacloud.2";
  if (effectiveTarget === "linux-x64" && !hasFlag("--build-postrust-from-source")) {
    const layerUrl = postrustPins["SUPACLOUD_POSTRUST_TEMPORARY_LAYER_URL"];
    const releaseTag = postrustPins["SUPACLOUD_POSTRUST_TEMPORARY_RELEASE_TAG"];
    const layerSha = postrustPins["SUPACLOUD_POSTRUST_TEMPORARY_LAYER_SHA256"];
    const binSha = postrustPins["SUPACLOUD_POSTRUST_TEMPORARY_BINARY_SHA256"];
    if (layerUrl && layerSha && binSha) {
      const tarPath = join(workDir, "postrust-layer.tar.gz");
      const ghDl = releaseTag
        ? Bun.spawnSync(
            [
              "gh",
              "release",
              "download",
              releaseTag,
              "--repo",
              "vibeunion/supacloud",
              "--pattern",
              basename(layerUrl),
              "--output",
              tarPath,
              "--clobber",
            ],
            { cwd: workDir, env: process.env, stdout: "inherit", stderr: "ignore" },
          )
        : { exitCode: 1 };
      if (ghDl.exitCode !== 0 || !existsSync(tarPath)) {
        const curlDl = Bun.spawnSync(["curl", "-fsSL", "-o", tarPath, layerUrl], {
          cwd: workDir,
          env: process.env,
          stdout: "inherit",
          stderr: "ignore",
        });
        if (curlDl.exitCode !== 0 && existsSync(tarPath)) {
          rmSync(tarPath, { force: true });
        }
      }
      if (existsSync(tarPath)) {
        if (sha256File(tarPath) !== layerSha.toLowerCase()) {
          throw new Error("Pinned Postrust layer archive SHA-256 mismatch");
        }
        const extractDir = join(workDir, "postrust-extract");
        mkdirSync(extractDir, { recursive: true });
        runChecked(["tar", "-xzf", tarPath, "-C", extractDir], workDir);
        const cand = join(extractDir, "usr", "local", "bin", "postrust");
        const alt = join(extractDir, "postrust");
        const found = existsSync(cand) ? cand : existsSync(alt) ? alt : undefined;
        if (!found || sha256File(found) !== binSha.toLowerCase()) {
          throw new Error("Pinned Postrust binary SHA-256 mismatch");
        }
        chmodSync(found, 0o755);
        result.postrust = found;
      } else {
        console.log(
          `[0/4] Pinned release layer ${releaseTag ?? layerUrl} not yet published; building SHA-256 verified patched Postrust (${tempVer}) from pinned source...`,
        );
        result.postrust = buildPatchedPostrustFromPinnedSource(
          repoRoot,
          postrustPins,
          rustTargetTriple,
          workDir,
        );
      }
    }
  } else if (
    effectiveTarget === "darwin-arm64" ||
    effectiveTarget === "darwin-x64" ||
    effectiveTarget === "linux-arm64" ||
    hasFlag("--build-postrust-from-source")
  ) {
    const envPostrust = process.env["SUPACLOUD_POSTRUST_BIN"]?.trim();
    if (envPostrust && existsSync(envPostrust) && !hasFlag("--build-postrust-from-source")) {
      result.postrust = envPostrust;
    } else {
      console.log(
        `[0/4] Building SHA-256 verified patched Postrust (${tempVer}) for ${effectiveTarget ?? "host"}...`,
      );
      result.postrust = buildPatchedPostrustFromPinnedSource(
        repoRoot,
        postrustPins,
        rustTargetTriple,
        workDir,
      );
    }
  }

  if (effectiveTarget === "linux-x64" || effectiveTarget === "linux-arm64") {
    const gotruePins = parseShellVars(join(repoRoot, "scripts", "lib", "gotrue_upgrade.sh"));
    const ver = gotruePins["SUPACLOUD_GOTRUE_DEFAULT_VERSION"];
    const isArm = effectiveTarget === "linux-arm64";
    const archLabel = isArm ? "arm64" : "amd64";
    const expectedSha = isArm
      ? gotruePins["SUPACLOUD_GOTRUE_ARM64_SHA256"]
      : gotruePins["SUPACLOUD_GOTRUE_AMD64_SHA256"];
    if (ver && expectedSha) {
      const ghHost = "github.com";
      const asset = `auth-${ver}-${archLabel}.tar.xz`;
      const downloadUrl = `https://${ghHost}/supabase/auth/releases/download/${ver}/${asset}`;
      const tarPath = join(workDir, asset);
      runChecked(["curl", "-fsSL", "-o", tarPath, downloadUrl], workDir);
      if (sha256File(tarPath) !== expectedSha.toLowerCase()) {
        throw new Error(`Pinned GoTrue (${archLabel}) archive SHA-256 mismatch`);
      }
      const extractDir = join(workDir, "gotrue-extract");
      mkdirSync(extractDir, { recursive: true });
      runChecked(["tar", "-xJf", tarPath, "-C", extractDir], workDir);
      const bin = existsSync(join(extractDir, "auth"))
        ? join(extractDir, "auth")
        : join(extractDir, "gotrue");
      if (!existsSync(bin)) {
        throw new Error("Extracted GoTrue archive did not contain 'auth' binary");
      }
      chmodSync(bin, 0o755);
      result.gotrue = bin;
    }
  } else if (effectiveTarget === "darwin-arm64" || effectiveTarget === "darwin-x64") {
    const darwinGotrue = discoverOrBuildDarwinGotrue(repoRoot, effectiveTarget, workDir);
    if (darwinGotrue) result.gotrue = darwinGotrue;
  }

  return result;
}

function buildPinnedFerriskeyFromSource(
  repoRoot: string,
  rustTargetTriple: string | undefined,
  workDir: string,
): string {
  const fkPins = parseShellVars(join(repoRoot, "scripts", "lib", "ferriskey_upgrade.sh"));
  const targetVersion =
    process.env["FERRISKEY_VERSION"]?.trim() ||
    fkPins["SUPACLOUD_FERRISKEY_DEFAULT_VERSION"] ||
    "v0.10.2";
  const repoSlug =
    process.env["SUPACLOUD_FERRISKEY_REPO_SLUG"]?.trim() ||
    fkPins["SUPACLOUD_FERRISKEY_REPO_SLUG"] ||
    "ferriskey/ferriskey";
  const srcDir = join(workDir, "ferriskey-src");
  const sourceArchive = process.env["FERRISKEY_SOURCE_ARCHIVE"]?.trim();
  if (sourceArchive && existsSync(sourceArchive)) {
    mkdirSync(srcDir, { recursive: true });
    runChecked(["tar", "-xzf", sourceArchive, "-C", srcDir, "--strip-components=1"], workDir);
  } else {
    runChecked(
      ["gh", "repo", "clone", repoSlug, srcDir, "--", "--branch", targetVersion, "--depth", "1"],
      workDir,
    );
  }

  let hasServerBin = false;
  let apiPackage = "api";
  const manifestCandidates = [join(srcDir, "Cargo.toml")];
  for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const subManifest = join(srcDir, entry.name, "Cargo.toml");
      if (existsSync(subManifest)) manifestCandidates.push(subManifest);
    }
  }
  for (const mf of manifestCandidates) {
    if (!existsSync(mf)) continue;
    const manifest = readFileSync(mf, "utf8");
    if (manifest.includes("ferriskey-server")) {
      hasServerBin = true;
      break;
    }
    const packageName = /^name\s*=\s*"([^"]+)"/m.exec(manifest)?.[1];
    if (packageName && ["ferriskey-api", "api"].includes(packageName)) {
      apiPackage = packageName;
    }
  }

  const hostRustTriple =
    platform() === "linux"
      ? arch() === "arm64"
        ? "aarch64-unknown-linux-gnu"
        : "x86_64-unknown-linux-gnu"
      : platform() === "darwin"
        ? arch() === "arm64"
          ? "aarch64-apple-darwin"
          : "x86_64-apple-darwin"
        : undefined;
  const cleanTarget = rustTargetTriple?.replace(/\.\d+\.\d+$/, "");
  const isNativeFerriskeyTarget = !cleanTarget || cleanTarget === hostRustTriple;
  const { useZigbuild: rawZigbuild, glibcVersion } = resolveLinuxZigbuild(rustTargetTriple);
  const useZigbuild = rawZigbuild && !isNativeFerriskeyTarget;
  const cargoArgs = [
    "cargo",
    useZigbuild ? "zigbuild" : "build",
    "--release",
    "--locked",
    ...(hasServerBin ? ["--bin", "ferriskey-server"] : ["-p", apiPackage]),
  ];
  if (rustTargetTriple) {
    const targetSpec = useZigbuild
      ? /\.\d+\.\d+$/.test(rustTargetTriple)
        ? rustTargetTriple
        : `${rustTargetTriple}.${glibcVersion}`
      : rustTargetTriple;
    cargoArgs.push("--target", targetSpec);
  }
  if (useZigbuild) {
    delete process.env["CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER"];
    delete process.env["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER"];
  }
  const isolatedTargetDir = join(workDir, "ferriskey-cargo-target");
  const buildEnv: NodeJS.ProcessEnv = {
    SQLX_OFFLINE: "true",
    CARGO_TARGET_DIR: isolatedTargetDir,
    CARGO_PROFILE_RELEASE_LTO: "off",
    CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "16",
  };
  if (platform() === "darwin" && !process.env["OPENSSL_DIR"]) {
    for (const cand of ["/opt/homebrew/opt/openssl@3", "/usr/local/opt/openssl@3"]) {
      if (existsSync(cand)) {
        buildEnv["OPENSSL_DIR"] = cand;
        buildEnv["OPENSSL_LIB_DIR"] = join(cand, "lib");
        buildEnv["OPENSSL_INCLUDE_DIR"] = join(cand, "include");
        break;
      }
    }
  }
  const toolchain = process.env["RUSTUP_TOOLCHAIN"]?.trim() || pinnedRustToolchain(repoRoot);
  if (toolchain) buildEnv["RUSTUP_TOOLCHAIN"] = toolchain;
  runChecked(cargoArgs, srcDir, buildEnv);

  const builtDirTarget = rustTargetTriple
    ? useZigbuild
      ? rustTargetTriple.replace(/\.\d+\.\d+$/, "")
      : rustTargetTriple
    : undefined;
  const binNames = ["ferriskey-server", "ferriskey-api", "api"];
  const searchDirs = [
    ...(builtDirTarget ? [join(isolatedTargetDir, builtDirTarget, "release")] : []),
    join(isolatedTargetDir, "release"),
  ];
  for (const dir of searchDirs) {
    for (const name of binNames) {
      const cand = join(dir, name);
      if (existsSync(cand)) {
        chmodSync(cand, 0o755);
        return cand;
      }
    }
  }
  throw new Error(`Unable to locate compiled FerrisKey binary under ${isolatedTargetDir}`);
}

const repoRoot = resolve(import.meta.dir, "..");
const cratesDir = join(repoRoot, "crates");
const cargoTargetDir = process.env["CARGO_TARGET_DIR"]
  ? resolve(process.env["CARGO_TARGET_DIR"])
  : join(cratesDir, "target");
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
const zstdLevel = argVal("--zstd-level") ?? "9";
const isNativeTarget = !targetName || targetName === hostPresetName();

const workDir = mkdtempSync(join(tmpdir(), "supacloud-single-build-"));

try {
  let postrustBin = argVal("--postrust-bin") ?? process.env["SUPACLOUD_POSTRUST_BIN"]?.trim();
  let ferriskeyBin = argVal("--ferriskey-bin") ?? process.env["SUPACLOUD_FERRISKEY_BIN"]?.trim();
  let gotrueBin = argVal("--gotrue-bin");
  let postgresDir = argVal("--postgres-dir");

  if (
    hasFlag("--fetch-sidecars") ||
    hasFlag("--build-postrust-from-source") ||
    hasFlag("--build-gotrue-from-source")
  ) {
    console.log("[0/4] Resolving SHA-256 verified pinned Postrust / GoTrue sidecars...");
    const fetched = fetchVerifiedPinnedSidecars(repoRoot, targetName, rustTarget, workDir);
    if (!postrustBin && fetched.postrust) postrustBin = fetched.postrust;
    if (!gotrueBin && fetched.gotrue) gotrueBin = fetched.gotrue;
  }

  if (!ferriskeyBin && hasFlag("--build-ferriskey-from-source")) {
    console.log("[0/4] Building pinned zero-fork FerrisKey (v0.10.2) OIDC sidecar from source...");
    ferriskeyBin = buildPinnedFerriskeyFromSource(repoRoot, rustTarget, workDir);
  }

  if (hasFlag("--require-sidecars")) {
    if (!postrustBin || !existsSync(postrustBin)) {
      throw new Error(
        "--require-sidecars failed: postrust binary is missing (pass --postrust-bin or --fetch-sidecars)",
      );
    }
    if (!ferriskeyBin || !existsSync(ferriskeyBin)) {
      throw new Error(
        "--require-sidecars failed: ferriskey binary is missing (pass --ferriskey-bin or --build-ferriskey-from-source)",
      );
    }
  }

  if (!postgresDir && hasFlag("--auto-stage-postgres") && isNativeTarget) {
    const hostPg = discoverHostPostgresDir();
    if (hostPg) {
      console.log(`[0/4] Staging relocatable portable PostgreSQL + extensions from ${hostPg}...`);
      postgresDir = stagePortablePostgresTree(hostPg, workDir);
    }
  } else if (postgresDir && hasFlag("--stage-postgres")) {
    postgresDir = stagePortablePostgresTree(resolve(postgresDir), workDir);
  }

  // 1. Compile the self-contained BunJS Edge Function + Studio Worker (`standalone-worker.ts`)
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
  console.log("[1/4] Compiling standalone BunJS Edge Worker + Studio runtime...");
  runChecked(bunBuildCmd, repoRoot);

  // 2. Build the host packer tool (`supacloud-standalone` without embedded bundle)
  console.log("[2/4] Building host SCR1 runtime packer...");
  runChecked(
    ["cargo", "build", "--release", "-p", "supacloud-standalone"],
    cratesDir,
    { SUPACLOUD_EMBED_RUNTIME_BUNDLE: "" },
  );
  const hostPacker = join(cargoTargetDir, "release", `supacloud-standalone${exeExt}`);

  // 3. Pack compiled BunJS worker (+ postrust / gotrue / portable postgres) into Zstd SCR1 payload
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
  if (ferriskeyBin) {
    if (!existsSync(ferriskeyBin)) throw new Error(`--ferriskey-bin not found: ${ferriskeyBin}`);
    packCmd.push("--ferriskey-bin", resolve(ferriskeyBin));
  }
  if (gotrueBin) {
    if (!existsSync(gotrueBin)) throw new Error(`--gotrue-bin not found: ${gotrueBin}`);
    packCmd.push("--gotrue-bin", resolve(gotrueBin));
  }
  if (postgresDir) {
    if (!existsSync(postgresDir)) throw new Error(`--postgres-dir not found: ${postgresDir}`);
    packCmd.push("--postgres-dir", resolve(postgresDir));
  }
  console.log("[3/4] Packing Zstd SCR1 full-parity embedded runtime archive...");
  runChecked(packCmd, repoRoot);

  // 4. Re-link final single-file Rust binary with SCR1 embedded in `.rodata`
  const effectiveRustTarget =
    rustTarget ??
    (platform() === "linux"
      ? arch() === "arm64"
        ? "aarch64-unknown-linux-gnu"
        : "x86_64-unknown-linux-gnu"
      : undefined);
  const { useZigbuild, glibcVersion } = resolveLinuxZigbuild(effectiveRustTarget);

  const baseRustTarget = effectiveRustTarget?.replace(/\.\d+\.\d+$/, "");
  const finalBuildCmd = useZigbuild
    ? [
        "cargo",
        "zigbuild",
        "--release",
        "-p",
        "supacloud-standalone",
        "--target",
        /\.\d+\.\d+$/.test(effectiveRustTarget!)
          ? effectiveRustTarget!
          : `${effectiveRustTarget!}.${glibcVersion}`,
      ]
    : [
        "cargo",
        "build",
        "--release",
        "-p",
        "supacloud-standalone",
        ...(rustTarget ? ["--target", rustTarget] : []),
      ];
  const finalBuildEnv: NodeJS.ProcessEnv = {
    SUPACLOUD_EMBED_RUNTIME_BUNDLE: bundlePath,
  };
  if (useZigbuild) {
    // Prevent host GCC linker overrides from bypassing cargo-zigbuild's glibc-pinned zig cc wrapper.
    delete process.env["CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER"];
    delete process.env["CARGO_TARGET_X86_64_UNKNOWN_LINUX_GNU_LINKER"];
  }
  console.log(
    `[4/4] Linking final self-contained single-file SupaCloud binary${
      useZigbuild ? ` (cargo-zigbuild glibc ${glibcVersion})` : ""
    }...`,
  );
  runChecked(finalBuildCmd, cratesDir, finalBuildEnv);

  const builtBin =
    useZigbuild || rustTarget
      ? join(
          cargoTargetDir,
          (useZigbuild ? baseRustTarget : rustTarget)!,
          "release",
          `supacloud-standalone${exeExt}`,
        )
      : join(cargoTargetDir, "release", `supacloud-standalone${exeExt}`);

  mkdirSync(dirname(outPath), { recursive: true });
  copyFileSync(builtBin, outPath);
  const sha = sha256File(outPath);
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
        embeddedFerriskey: Boolean(ferriskeyBin),
        embeddedGotrue: Boolean(gotrueBin),
        embeddedPostgres: Boolean(postgresDir),
      },
      null,
      2,
    ),
  );
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
