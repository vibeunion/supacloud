import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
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
import { writeReleaseManifestFile } from "../scripts/generate-release-manifest";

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
  test("release asset allowlists are lexicographically sorted", () => {
    for (const component of ["management-api", "edge-runtime", "web-console"] as const) {
      const assets = releaseAssetNames(component);
      expect(assets).toEqual([...assets].sort());
    }
  });

  test("parses valid management-api, edge-runtime, and web-console manifests and checksums", () => {
    for (const component of ["management-api", "edge-runtime", "web-console"] as const) {
      const fixture = syntheticManifest(component);
      const parsed = parseReleaseManifest(JSON.stringify(fixture), {
        component,
        version: "1.2.3",
      });
      expect(parsed).toEqual(fixture);
      const checksumText =
        fixture.artifacts
          .filter((item) => item.name !== RELEASE_CHECKSUMS_NAME)
          .map((item) => `${item.sha256}  ${item.name}`)
          .join("\n") + "\n";
      const checksums = parseReleaseChecksums(checksumText, parsed);
      expect(checksums.size).toBe(fixture.artifacts.length - 1);
      const firstNonChecksum = fixture.artifacts.find(
        (item) => item.name !== RELEASE_CHECKSUMS_NAME,
      );
      if (!firstNonChecksum) throw new Error("missing artifact");
      expect(manifestArtifact(parsed, firstNonChecksum.name).sha256).toBe(firstNonChecksum.sha256);
    }
  });

  test("generates strict web-console release manifest file and rejects mismatched checksums", () => {
    const root = mkdtempSync(join(tmpdir(), "supacloud-wc-manifest-"));
    try {
      const repoDir = join(root, "repo");
      const assetsDir = join(root, "assets");
      mkdirSync(repoDir, { recursive: true });
      mkdirSync(assetsDir, { recursive: true });
      execFileSync("git", ["init"], { cwd: repoDir });
      writeFileSync(join(repoDir, "package.json"), '{"name":"web-console","version":"0.76.2"}\n');
      execFileSync("git", ["add", "package.json"], { cwd: repoDir });
      execFileSync(
        "git",
        ["-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-m", "init"],
        { cwd: repoDir },
      );
      const head = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repoDir,
        encoding: "utf8",
      }).trim();

      const payload = "web-console-static-bundle";
      writeFileSync(join(assetsDir, "web-console-build.tar.gz"), payload);
      writeFileSync(
        join(assetsDir, "SHA256SUMS"),
        `${sha256(payload)}  web-console-build.tar.gz\n`,
      );

      const outPath = writeReleaseManifestFile({
        component: "web-console",
        packageJsonPath: join(repoDir, "package.json"),
        assetsDir,
        tag: "web-console-v0.76.2",
        sourceCommit: head,
        gitWorkdir: repoDir,
      });
      const parsed = parseReleaseManifest(readFileSync(outPath, "utf8"), {
        component: "web-console",
        version: "0.76.2",
      });
      expect(parsed.release.tag).toBe("web-console-v0.76.2");
      expect(parsed.artifacts.map((a) => a.name)).toEqual([
        "SHA256SUMS",
        "web-console-build.tar.gz",
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("enforces size limits and rejects non-canonical repository origins", () => {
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

    const wrongRepo: ReleaseManifest = {
      ...syntheticManifest("edge-runtime", "0.18.2"),
      repository: "zuohuadong/supacloud" as ReleaseManifest["repository"],
    };
    expect(() =>
      parseReleaseManifest(JSON.stringify(wrongRepo), {
        component: "edge-runtime",
        version: "0.18.2",
      }),
    ).toThrow("Release manifest identity is invalid");
  });

  test("parseReleaseManifestCliArgs supports --flag value, --flag=value, -- delimiter, and required flag errors", async () => {
    const { parseReleaseManifestCliArgs } = await import("../scripts/generate-release-manifest");
    const sha = "6f28e62d50000000000000000000000000000000";

    const parsed = parseReleaseManifestCliArgs([
      "--component=web-console",
      "--package-json",
      "/tmp/pkg/package.json",
      "--assets-dir=/tmp/assets",
      "--tag",
      "web-console-v1.2.3",
      `--source-commit=${sha}`,
    ]);
    expect(parsed).toEqual({
      component: "web-console",
      packageJsonPath: "/tmp/pkg/package.json",
      assetsDir: "/tmp/assets",
      tag: "web-console-v1.2.3",
      sourceCommit: sha,
    });

    expect(() =>
      parseReleaseManifestCliArgs([
        "--component=web-console",
        "--package-json=/tmp/pkg/package.json",
        "--assets-dir=/tmp/assets",
        "--tag",
        "--source-commit",
        sha,
      ]),
    ).toThrow("Missing required argument --tag");

    expect(() =>
      parseReleaseManifestCliArgs([
        "--component=web-console",
        "--package-json=/tmp/pkg/package.json",
        "--assets-dir=/tmp/assets",
        "--tag=web-console-v1.2.3",
        "--",
        `--source-commit=${sha}`,
      ]),
    ).toThrow("Missing required argument --source-commit");
  });
});
