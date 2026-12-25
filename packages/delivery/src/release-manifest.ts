export const RELEASE_MANIFEST_NAME = "SUPACLOUD-RELEASE.json";
export const RELEASE_ATTESTATION_NAME = "SUPACLOUD-RELEASE.attestation.jsonl";
export const RELEASE_CHECKSUMS_NAME = "SHA256SUMS";
export const RELEASE_REPOSITORY = "vibeunion/supacloud";
export const RELEASE_SOURCE_REF = "refs/heads/main";
export const RELEASE_SIGNER_WORKFLOW = `${RELEASE_REPOSITORY}/.github/workflows/release-please.yml`;
export const LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY = {
  repository: "zuohuadong/supacloud",
  workflow: "zuohuadong/supacloud/.github/workflows/release-please.yml",
  component: "edge-runtime",
  version: "0.18.2",
  tag: "edge-runtime-v0.18.2",
  sourceCommit: "c6a3a87cf4e41e0f3dafadb018dd0c7d5b99b7d9",
} as const;
const MEBIBYTE = 1024 * 1024;

export const RELEASE_BUNDLE_SIZE_LIMITS = {
  manifest: MEBIBYTE,
  checksums: MEBIBYTE,
  attestation: 32 * MEBIBYTE,
  managementBinary: 160 * MEBIBYTE,
  edgeRuntimeBinary: 160 * MEBIBYTE,
  webConsole: 64 * MEBIBYTE,
  edgeGateway: 96 * MEBIBYTE,
  total: 384 * MEBIBYTE,
} as const;

export type ReleaseComponent = "management-api" | "edge-runtime" | "web-console";

const RELEASE_ASSETS: Record<ReleaseComponent, readonly string[]> = {
  "management-api": [
    "SHA256SUMS",
    "supacloud-data-gateway-linux-amd64",
    "supacloud-data-gateway-linux-arm64",
    "supacloud-edge-gateway-linux-amd64",
    "supacloud-edge-gateway-linux-arm64",
    "supacloud-image-candle-linux-amd64",
    "supacloud-image-candle-linux-arm64",
    "supacloud-image-linux-amd64",
    "supacloud-image-linux-arm64",
    "supacloud-jit-gateway-linux-amd64",
    "supacloud-jit-gateway-linux-arm64",
    "supacloud-linux-amd64",
    "supacloud-linux-arm64",
    "supacloud-opsd-linux-amd64",
    "supacloud-opsd-linux-arm64",
    "supacloud-platformd-linux-amd64",
    "supacloud-platformd-linux-arm64",
    "supacloud-realtime-gateway-linux-amd64",
    "supacloud-realtime-gateway-linux-arm64",
    "supacloud-worker-supervisor-linux-amd64",
    "supacloud-worker-supervisor-linux-arm64",
    "web-console-build.tar.gz",
  ],
  "edge-runtime": [
    "SHA256SUMS",
    "supacloud-edge-runtime-linux-amd64",
    "supacloud-edge-runtime-linux-arm64",
    "supacloud-edge-runtime-macos-amd64",
    "supacloud-edge-runtime-macos-arm64",
  ],
  "web-console": [
    "SHA256SUMS",
    "web-console-build.tar.gz",
  ],
};

export type ReleaseManifestArtifact = {
  name: string;
  sha256: string;
  size: number;
};

export type ReleaseManifest = {
  schemaVersion: 1;
  repository: typeof RELEASE_REPOSITORY | typeof LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.repository;
  source: {
    ref: typeof RELEASE_SOURCE_REF;
    commit: string;
  };
  workflow: typeof RELEASE_SIGNER_WORKFLOW | typeof LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.workflow;
  release: {
    component: ReleaseComponent;
    version: string;
    tag: string;
  };
  artifacts: ReleaseManifestArtifact[];
};

export type ExpectedReleaseManifest = {
  component: ReleaseComponent;
  version: string;
};

function isPlainRecord(candidate: unknown): candidate is Record<string, unknown> {
  return Boolean(candidate) && typeof candidate === "object" && !Array.isArray(candidate);
}

function manifestObject(candidate: unknown, label: string): Record<string, unknown> {
  if (!isPlainRecord(candidate)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return candidate;
}

function assertExactKeys(record: Record<string, unknown>, keys: string[], label: string): void {
  const actual = Object.keys(record).sort();
  const expected = [...keys].sort();
  if (actual.length !== expected.length || actual.some((key, index) => key !== expected[index])) {
    throw new Error(`${label} contains unsupported or missing fields`);
  }
}

function exactStableVersion(version: unknown): string {
  if (typeof version !== "string" || !/^\d+\.\d+\.\d+$/.test(version)) {
    throw new Error("Release manifest version must be an exact stable version");
  }
  return version;
}

export function releaseTag(component: ReleaseComponent, version: string): string {
  exactStableVersion(version);
  return `${component}-v${version}`;
}

export function releaseAssetNames(component: ReleaseComponent): readonly string[] {
  return RELEASE_ASSETS[component];
}

export function releaseAssetSizeLimit(component: ReleaseComponent, name: string): number {
  if (name === "SHA256SUMS") {
    return RELEASE_BUNDLE_SIZE_LIMITS.checksums;
  }
  if (name === "web-console-build.tar.gz" || component === "web-console") {
    return RELEASE_BUNDLE_SIZE_LIMITS.webConsole;
  }
  if (name.startsWith("supacloud-edge-gateway-")) return RELEASE_BUNDLE_SIZE_LIMITS.edgeGateway;
  return component === "management-api"
    ? RELEASE_BUNDLE_SIZE_LIMITS.managementBinary
    : RELEASE_BUNDLE_SIZE_LIMITS.edgeRuntimeBinary;
}

function parseSource(candidate: unknown): ReleaseManifest["source"] {
  const source = manifestObject(candidate, "Release manifest source");
  assertExactKeys(source, ["ref", "commit"], "Release manifest source");
  const commit = source["commit"];
  if (source["ref"] !== RELEASE_SOURCE_REF || typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error("Release manifest source is invalid");
  }
  return { ref: RELEASE_SOURCE_REF, commit };
}

function parseRelease(candidate: unknown, expected: ExpectedReleaseManifest): ReleaseManifest["release"] {
  const release = manifestObject(candidate, "Release manifest release");
  assertExactKeys(release, ["component", "version", "tag"], "Release manifest release");
  const version = exactStableVersion(release["version"]);
  const tag = release["tag"];
  const expectedTag = releaseTag(expected.component, expected.version);
  if (release["component"] !== expected.component || version !== expected.version || typeof tag !== "string" || tag !== expectedTag) {
    throw new Error("Release manifest component, version, or tag does not match the requested release");
  }
  return { component: expected.component, version, tag };
}

function parseArtifact(candidate: unknown, index: number): ReleaseManifestArtifact {
  const artifact = manifestObject(candidate, `Release manifest artifact ${index}`);
  assertExactKeys(artifact, ["name", "sha256", "size"], `Release manifest artifact ${index}`);
  const name = artifact["name"];
  const sha256 = artifact["sha256"];
  const size = artifact["size"];
  if (
    typeof name !== "string"
    || !/^[A-Za-z0-9._-]+$/.test(name)
    || typeof sha256 !== "string"
    || !/^[0-9a-f]{64}$/.test(sha256)
    || typeof size !== "number"
    || !Number.isSafeInteger(size)
    || size <= 0
  ) {
    throw new Error(`Release manifest artifact ${index} is invalid`);
  }
  return { name, sha256, size };
}

function parseArtifacts(candidate: unknown, component: ReleaseComponent): ReleaseManifestArtifact[] {
  if (!Array.isArray(candidate)) throw new Error("Release manifest artifacts must be an array");
  const artifacts = candidate.map(parseArtifact);
  const expectedNames = releaseAssetNames(component);
  const actualNames = artifacts.map((artifact) => artifact.name);
  if (actualNames.length !== expectedNames.length
    || actualNames.some((name, index) => name !== expectedNames[index])) {
    throw new Error(`Release manifest artifacts do not match the ${component} allowlist`);
  }
  const oversized = artifacts.find((artifact) => artifact.size > releaseAssetSizeLimit(component, artifact.name));
  if (oversized) throw new Error(`Release manifest artifact ${oversized.name} exceeds its size limit`);
  return artifacts;
}

function parseIdentity(
  manifest: Record<string, unknown>,
  source: ReleaseManifest["source"],
  release: ReleaseManifest["release"],
): Pick<ReleaseManifest, "repository" | "workflow"> {
  if (manifest["repository"] === RELEASE_REPOSITORY && manifest["workflow"] === RELEASE_SIGNER_WORKFLOW) {
    return {
      repository: RELEASE_REPOSITORY,
      workflow: RELEASE_SIGNER_WORKFLOW,
    };
  }
  if (
    manifest["repository"] === LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.repository
    && manifest["workflow"] === LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.workflow
    && release.component === LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.component
    && release.version === LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.version
    && release.tag === LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.tag
    && source.commit === LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.sourceCommit
  ) {
    return {
      repository: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.repository,
      workflow: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.workflow,
    };
  }
  throw new Error("Release manifest identity is invalid");
}

export function parseReleaseManifest(text: string, expected: ExpectedReleaseManifest): ReleaseManifest {
  let candidate: unknown;
  try {
    candidate = JSON.parse(text);
  } catch {
    throw new Error("Release manifest is not valid JSON");
  }
  const manifest = manifestObject(candidate, "Release manifest");
  assertExactKeys(manifest, ["schemaVersion", "repository", "source", "workflow", "release", "artifacts"], "Release manifest");
  if (manifest["schemaVersion"] !== 1) throw new Error("Release manifest identity is invalid");
  const source = parseSource(manifest["source"]);
  const release = parseRelease(manifest["release"], expected);
  const identity = parseIdentity(manifest, source, release);
  return {
    schemaVersion: 1,
    ...identity,
    source,
    release,
    artifacts: parseArtifacts(manifest["artifacts"], expected.component),
  };
}

export function manifestArtifact(manifest: ReleaseManifest, name: string): ReleaseManifestArtifact {
  const artifact = manifest.artifacts.find((candidate) => candidate.name === name);
  if (!artifact) throw new Error(`Release manifest does not contain ${name}`);
  return artifact;
}

export function parseReleaseChecksums(text: string, manifest: ReleaseManifest): Map<string, string> {
  const lines = text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
  const expectedNames = releaseAssetNames(manifest.release.component)
    .filter((name) => name !== RELEASE_CHECKSUMS_NAME);
  if (lines.length !== expectedNames.length) throw new Error("SHA256SUMS has an unexpected number of entries");
  const checksums = new Map<string, string>();
  lines.forEach((line, index) => {
    const match = line.match(/^([0-9a-f]{64})  ([A-Za-z0-9._-]+)$/);
    const digest = match?.[1];
    const name = match?.[2];
    if (!digest || !name || name !== expectedNames[index]) {
      throw new Error("SHA256SUMS is not strict or sorted");
    }
    if (manifestArtifact(manifest, name).sha256 !== digest) {
      throw new Error(`SHA256SUMS and release manifest disagree for ${name}`);
    }
    checksums.set(name, digest);
  });
  return checksums;
}
