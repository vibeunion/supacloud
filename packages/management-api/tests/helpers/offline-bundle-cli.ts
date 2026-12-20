import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type {
  OfflineArchitecture,
  OfflineBundleKind,
  OfflineBundleManifest,
} from "../../../delivery/src/offline-bundle";

export interface BuildOfflineBundleOptions {
  kind: OfflineBundleKind;
  releaseVersion: string;
  architecture: OfflineArchitecture;
  outputDir: string;
  sourceCommit?: string;
  minGlibcVersion?: string;
  artifactsSourceDir?: string;
  syntheticSmoke?: boolean;
  arm64_64k_page_verified?: boolean;
  addonId?: string;
  targetComponent?: string;
  compression?: "xz" | "gzip";
  unxzPath?: string;
  signingPrivateKeyPem?: string;
  signingPublicKeyPem?: string;
  repoRoot?: string;
}

export interface BuiltOfflineBundleArtifact {
  bundleId: string;
  bundleKind: OfflineBundleKind;
  archiveFileName: string;
  archivePath: string;
  archiveSha256: string;
  archiveSizeBytes: number;
  manifest: OfflineBundleManifest;
  signatureBase64: string;
  publicKeyPem: string;
  selfExtractingFileName?: string;
  selfExtractingPath?: string;
  selfExtractingSha256?: string;
  selfExtractingSizeBytes?: number;
  selfExtractingMetadataPath?: string;
  unxzSha256?: string;
}

const REPO_ROOT = resolve(import.meta.dir, "../../../..");

function resolvePlatformdBinary(): string {
  for (const rel of [
    "crates/target/debug/supacloud-platformd",
    "crates/target/release/supacloud-platformd",
  ]) {
    const candidate = resolve(REPO_ROOT, rel);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error("supacloud-platformd binary not found in crates/target/{debug,release}");
}

export async function buildOfflineBundle(
  options: BuildOfflineBundleOptions,
): Promise<BuiltOfflineBundleArtifact> {
  const bin = resolvePlatformdBinary();
  const args = [
    bin,
    "build-offline-bundle",
    "--json-full",
    "--repo-root",
    options.repoRoot ?? REPO_ROOT,
    "--kind",
    options.kind,
    "--version",
    options.releaseVersion,
    "--arch",
    options.architecture,
    "--output-dir",
    options.outputDir,
  ];
  if (options.sourceCommit) args.push("--source-commit", options.sourceCommit);
  if (options.minGlibcVersion) args.push("--min-glibc-version", options.minGlibcVersion);
  if (options.artifactsSourceDir) args.push("--artifacts-dir", options.artifactsSourceDir);
  if (options.addonId) args.push("--addon-id", options.addonId);
  if (options.targetComponent) args.push("--target-component", options.targetComponent);
  if (options.compression) args.push("--compression", options.compression);
  if (options.unxzPath) args.push("--unxz", options.unxzPath);
  if (options.syntheticSmoke) args.push("--synthetic-smoke");
  if (options.arm64_64k_page_verified) args.push("--arm64-64k-page-verified");

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string") env[k] = v;
  }
  if (options.signingPrivateKeyPem !== undefined) {
    env["SUPACLOUD_OFFLINE_SIGNING_PRIVATE_KEY_PEM"] = options.signingPrivateKeyPem;
  } else {
    delete env["SUPACLOUD_OFFLINE_SIGNING_PRIVATE_KEY_PEM"];
  }
  if (options.signingPublicKeyPem !== undefined) {
    env["SUPACLOUD_OFFLINE_SIGNING_PUBLIC_KEY_PEM"] = options.signingPublicKeyPem;
  } else {
    delete env["SUPACLOUD_OFFLINE_SIGNING_PUBLIC_KEY_PEM"];
  }

  const proc = Bun.spawn(args, { stdout: "pipe", stderr: "pipe", env });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (exitCode !== 0) {
    throw new Error(stderr.trim() || `supacloud-platformd build-offline-bundle exited ${exitCode}`);
  }
  return JSON.parse(stdout) as BuiltOfflineBundleArtifact;
}
