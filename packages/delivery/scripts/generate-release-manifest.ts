#!/usr/bin/env bun
/**
 * Strict Release Manifest Generator & Checksum Verifier (`SUPACLOUD-RELEASE.json`).
 *
 * Parity TypeScript/Bun implementation of `supacloud-platformd generate-release-manifest`
 * so pure Node/Web release jobs (such as `publish-web-console-artifacts`) can generate
 * and validate strict release manifests without compiling the Rust workspace.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  RELEASE_CHECKSUMS_NAME,
  RELEASE_MANIFEST_NAME,
  RELEASE_REPOSITORY,
  RELEASE_SIGNER_WORKFLOW,
  RELEASE_SOURCE_REF,
  parseReleaseChecksums,
  parseReleaseManifest,
  releaseAssetNames,
  releaseAssetSizeLimit,
  releaseTag,
  type ReleaseComponent,
  type ReleaseManifest,
  type ReleaseManifestArtifact,
} from "../src/release-manifest";

export type GenerateReleaseManifestOptions = {
  component: ReleaseComponent;
  packageJsonPath: string;
  assetsDir: string;
  tag: string;
  sourceCommit: string;
  gitWorkdir?: string;
};

function parseReleaseComponent(raw: string): ReleaseComponent {
  if (raw === "management-api" || raw === "edge-runtime" || raw === "web-console") {
    return raw;
  }
  throw new Error("--component must be management-api, edge-runtime, or web-console");
}

function readPackageVersion(packageJsonPath: string): string {
  const raw = readFileSync(packageJsonPath, "utf8");
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  const version = parsed["version"];
  if (typeof version !== "string" || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)) {
    throw new Error("Package version must be an exact stable version");
  }
  return version;
}

function assertSourceCommit(sourceCommit: string, gitWorkdir?: string): void {
  if (!/^[0-9a-f]{40}$/.test(sourceCommit)) {
    throw new Error("Source commit must be a lowercase Git SHA");
  }
  let head = "";
  try {
    head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: gitWorkdir ?? process.cwd(),
      encoding: "utf8",
    }).trim();
  } catch {
    throw new Error("Source commit does not match the checked out release commit");
  }
  if (head !== sourceCommit) {
    throw new Error("Source commit does not match the checked out release commit");
  }
}

function assertAssetDirectory(component: ReleaseComponent, assetsDir: string): void {
  const expected = [...releaseAssetNames(component)].sort();
  const actual = readdirSync(assetsDir).sort();
  if (actual.length !== expected.length || actual.some((name, idx) => name !== expected[idx])) {
    throw new Error(`${component} release assets do not match the strict allowlist`);
  }
}

function inspectReleaseArtifact(
  component: ReleaseComponent,
  canonicalAssetsDir: string,
  name: string,
): ReleaseManifestArtifact {
  const filePath = join(canonicalAssetsDir, name);
  let stats: ReturnType<typeof lstatSync>;
  let realFile: string;
  try {
    stats = lstatSync(filePath);
    realFile = realpathSync(filePath);
  } catch {
    throw new Error(`Release asset is not a direct regular file: ${name}`);
  }
  const nlinkOk = process.platform === "win32" || stats.nlink === 1;
  if (!stats.isFile() || stats.isSymbolicLink() || !nlinkOk || realFile !== filePath) {
    throw new Error(`Release asset is not a direct regular file: ${name}`);
  }
  if (stats.size <= 0) {
    throw new Error(`Release manifest artifact ${name} is empty`);
  }
  if (stats.size > releaseAssetSizeLimit(component, name)) {
    throw new Error(`Release manifest artifact ${name} exceeds its size limit`);
  }
  const bytes = readFileSync(filePath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { name, sha256, size: stats.size };
}

export function writeReleaseManifestFile(opts: GenerateReleaseManifestOptions): string {
  assertSourceCommit(opts.sourceCommit, opts.gitWorkdir);
  assertAssetDirectory(opts.component, opts.assetsDir);
  const version = readPackageVersion(opts.packageJsonPath);
  const expectedTag = releaseTag(opts.component, version);
  if (opts.tag !== expectedTag) {
    throw new Error("Release tag does not match the package version");
  }
  const canonicalAssetsDir = realpathSync(opts.assetsDir);
  const artifacts = releaseAssetNames(opts.component).map((name) =>
    inspectReleaseArtifact(opts.component, canonicalAssetsDir, name),
  );
  const candidate: ReleaseManifest = {
    schemaVersion: 1,
    repository: RELEASE_REPOSITORY,
    source: {
      ref: RELEASE_SOURCE_REF,
      commit: opts.sourceCommit,
    },
    workflow: RELEASE_SIGNER_WORKFLOW,
    release: {
      component: opts.component,
      version,
      tag: opts.tag,
    },
    artifacts,
  };
  const serialized = `${JSON.stringify(candidate, null, 2)}\n`;
  const validated = parseReleaseManifest(serialized, {
    component: opts.component,
    version,
  });
  const checksumsRaw = readFileSync(join(opts.assetsDir, RELEASE_CHECKSUMS_NAME), "utf8");
  parseReleaseChecksums(checksumsRaw, validated);

  const outputPath = join(opts.assetsDir, RELEASE_MANIFEST_NAME);
  writeFileSync(outputPath, serialized, { mode: 0o600 });
  if (process.platform !== "win32") {
    chmodSync(outputPath, 0o600);
  }
  return outputPath;
}

const REQUIRED_RELEASE_FLAGS = [
  "--component",
  "--package-json",
  "--assets-dir",
  "--tag",
  "--source-commit",
] as const;

export function parseReleaseManifestCliArgs(
  args: readonly string[],
): Omit<GenerateReleaseManifestOptions, "gitWorkdir"> {
  const { tokens } = parseArgs({
    args: [...args],
    tokens: true,
    strict: false,
    options: {
      component: { type: "string" },
      "package-json": { type: "string" },
      "assets-dir": { type: "string" },
      tag: { type: "string" },
      "source-commit": { type: "string" },
    },
  });

  const values: Record<string, string | undefined> = {};
  for (const token of tokens) {
    if (token.kind === "option-terminator") break;
    if (token.kind !== "option") continue;
    const flag = `--${token.name}`;
    if ((REQUIRED_RELEASE_FLAGS as readonly string[]).includes(flag)) {
      if (typeof token.value !== "string" || token.value.length === 0 || token.value.startsWith("--")) {
        throw new Error(`Missing required argument ${flag}`);
      }
      values[flag] = token.value;
    }
  }

  for (const flag of REQUIRED_RELEASE_FLAGS) {
    const val = values[flag];
    if (!val || val.startsWith("--")) {
      throw new Error(`Missing required argument ${flag}`);
    }
  }

  return {
    component: parseReleaseComponent(values["--component"]!),
    packageJsonPath: resolve(values["--package-json"]!),
    assetsDir: resolve(values["--assets-dir"]!),
    tag: values["--tag"]!,
    sourceCommit: values["--source-commit"]!,
  };
}

if (import.meta.main) {
  const out = writeReleaseManifestFile(parseReleaseManifestCliArgs(process.argv.slice(2)));
  console.log(out);
}
