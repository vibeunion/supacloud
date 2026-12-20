import { describe, expect, test } from "bun:test";
import {
  LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY,
  RELEASE_CHECKSUMS_NAME,
  RELEASE_REPOSITORY,
  RELEASE_SIGNER_WORKFLOW,
  RELEASE_SOURCE_REF,
  manifestArtifact,
  parseReleaseChecksums,
  parseReleaseManifest,
  releaseAssetNames,
  releaseTag,
} from "./release-manifest";

describe("@supacloud/delivery/release-manifest", () => {
  test("validates sorted management-api release manifests and SHA256SUMS", () => {
    const digest = "a".repeat(64);
    const artifacts = releaseAssetNames("management-api").map((name) => ({
      name,
      sha256: digest,
      size: 1024,
    }));
    const raw = JSON.stringify({
      schemaVersion: 1,
      repository: RELEASE_REPOSITORY,
      source: { ref: RELEASE_SOURCE_REF, commit: "b".repeat(40) },
      workflow: RELEASE_SIGNER_WORKFLOW,
      release: {
        component: "management-api",
        version: "0.170.0",
        tag: releaseTag("management-api", "0.170.0"),
      },
      artifacts,
    });
    const parsed = parseReleaseManifest(raw, {
      component: "management-api",
      version: "0.170.0",
    });
    expect(manifestArtifact(parsed, "supacloud-linux-amd64").sha256).toBe(digest);

    const checksumsText =
      releaseAssetNames("management-api")
        .filter((name) => name !== RELEASE_CHECKSUMS_NAME)
        .map((name) => `${digest}  ${name}`)
        .join("\n") + "\n";
    const checksums = parseReleaseChecksums(checksumsText, parsed);
    expect(checksums.get("supacloud-opsd-linux-amd64")).toBe(digest);
  });

  test("preserves legacy edge-runtime v0.18.2 release identity allowlist", () => {
    const digest = "c".repeat(64);
    const raw = JSON.stringify({
      schemaVersion: 1,
      repository: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.repository,
      source: {
        ref: RELEASE_SOURCE_REF,
        commit: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.sourceCommit,
      },
      workflow: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.workflow,
      release: {
        component: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.component,
        version: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.version,
        tag: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.tag,
      },
      artifacts: releaseAssetNames("edge-runtime").map((name) => ({
        name,
        sha256: digest,
        size: 512,
      })),
    });
    const parsed = parseReleaseManifest(raw, {
      component: "edge-runtime",
      version: "0.18.2",
    });
    expect(parsed.release.tag).toBe("edge-runtime-v0.18.2");
  });
});
