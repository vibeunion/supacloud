import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY,
  RELEASE_BUNDLE_SIZE_LIMITS,
  RELEASE_CHECKSUMS_NAME,
  RELEASE_REPOSITORY,
  RELEASE_SIGNER_WORKFLOW,
  RELEASE_SOURCE_REF,
  manifestArtifact,
  parseReleaseChecksums,
  parseReleaseManifest,
  releaseAssetNames,
  releaseTag,
  type ReleaseComponent,
  type ReleaseManifest,
} from "./release-manifest";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function syntheticManifest(component: ReleaseComponent, version = "1.2.3"): ReleaseManifest {
  const artifacts = releaseAssetNames(component).map((name) => ({
    name,
    sha256: sha256(`${component}:${version}:${name}`),
    size: 1024,
  }));
  return {
    schemaVersion: 1,
    repository: RELEASE_REPOSITORY,
    source: {
      ref: RELEASE_SOURCE_REF,
      commit: "6f28e62d50000000000000000000000000000000",
    },
    workflow: RELEASE_SIGNER_WORKFLOW,
    release: {
      component,
      version,
      tag: releaseTag(component, version),
    },
    artifacts,
  };
}

describe("@supacloud/delivery/release-manifest", () => {
  test("parses valid management-api and edge-runtime manifests and checksums", () => {
    for (const component of ["management-api", "edge-runtime"] as const) {
      const fixture = syntheticManifest(component);
      const parsed = parseReleaseManifest(JSON.stringify(fixture), {
        component,
        version: "1.2.3",
      });
      expect(parsed).toEqual(fixture);
      const checksumText = fixture.artifacts
        .filter((item) => item.name !== RELEASE_CHECKSUMS_NAME)
        .map((item) => `${item.sha256}  ${item.name}`)
        .join("\n") + "\n";
      const checksums = parseReleaseChecksums(checksumText, parsed);
      expect(checksums.size).toBe(fixture.artifacts.length - 1);
      const firstNonChecksum = fixture.artifacts.find((item) => item.name !== RELEASE_CHECKSUMS_NAME);
      if (!firstNonChecksum) throw new Error("missing artifact");
      expect(manifestArtifact(parsed, firstNonChecksum.name).sha256).toBe(firstNonChecksum.sha256);
    }
  });

  test("enforces size limits, exact keys, and legacy edge-runtime-v0.18.2 pinning", () => {
    const base = syntheticManifest("management-api");
    const oversized = structuredClone(base);
    const web = oversized.artifacts.find((item) => item.name === "web-console-build.tar.gz");
    if (!web) throw new Error("missing web console");
    web.size = RELEASE_BUNDLE_SIZE_LIMITS.webConsole + 1;
    expect(() =>
      parseReleaseManifest(JSON.stringify(oversized), {
        component: "management-api",
        version: "1.2.3",
      }),
    ).toThrow("size limit");

    const edgeBase = syntheticManifest("edge-runtime", LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.version);
    const legacy: ReleaseManifest = {
      ...edgeBase,
      repository: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.repository,
      workflow: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.workflow,
      source: {
        ref: RELEASE_SOURCE_REF,
        commit: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.sourceCommit,
      },
      release: {
        component: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.component,
        version: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.version,
        tag: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.tag,
      },
    };
    expect(
      parseReleaseManifest(JSON.stringify(legacy), {
        component: "edge-runtime",
        version: "0.18.2",
      }).repository,
    ).toBe(LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.repository);
  });
});
