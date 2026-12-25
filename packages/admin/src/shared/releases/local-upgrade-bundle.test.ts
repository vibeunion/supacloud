import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
    assertLocalGithubVerifier,
    assertLocalTrustedRootDirectory,
    assertLocalUpgradeBundleSize,
    assertSignedArtifact,
    downloadPinnedGithubCli,
    githubAttestationVerificationArguments,
    manifestAttestationDownloadUrl,
    parseGithubReleaseMetadata,
    prepareLocalUpgradeBundle,
    runGithubCli,
    runGithubCliDownload,
    serializeAttestationBundles,
    settleLocalBundleDownloads,
    type LocalUpgradeFile,
} from "./local-upgrade-bundle";
import {
    LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY,
    RELEASE_BUNDLE_SIZE_LIMITS,
    releaseAssetNames,
} from "@supacloud/delivery/release-manifest";
import {
    SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_FILENAME,
    SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_JSONL,
} from "./platformd-sigstore";
import * as sigstoreTrustedRoot from "./platformd-sigstore";

const RELEASE_TAG = "management-api-v0.50.31";

function setFixtureMode(filePath: string, mode: number): void {
    if ((mode & 0o7000) === 0) {
        chmodSync(filePath, mode);
        return;
    }
    const chmod = Bun.spawnSync(["chmod", mode.toString(8), filePath]);
    if (chmod.exitCode !== 0) {
        throw new Error(`Unable to set fixture mode ${mode.toString(8)}: ${chmod.stderr.toString().trim()}`);
    }
    const actualMode = statSync(filePath).mode & 0o7777;
    if (actualMode !== mode) {
        throw new Error(`Fixture mode is ${actualMode.toString(8)}, expected ${mode.toString(8)}`);
    }
}

function releaseMetadata(downloadUrl: string): unknown {
    return {
        tag_name: RELEASE_TAG,
        draft: false,
        prerelease: false,
        assets: [{
            name: "SUPACLOUD-RELEASE.json",
            browser_download_url: downloadUrl,
        }],
    };
}

function withFakeGithubCli(script: string, run: () => Promise<void>, mode = 0o700): Promise<void> {
    const directory = mkdtempSync(join(tmpdir(), "supacloud-admin-gh-"));
    const executable = join(directory, "gh");
    const previousPath = process.env.PATH;
    writeFileSync(executable, script, { mode });
    setFixtureMode(executable, mode);
    process.env.PATH = `${directory}:${previousPath || ""}`;
    return run().finally(() => {
        if (previousPath === undefined) delete process.env.PATH;
        else process.env.PATH = previousPath;
        rmSync(directory, { recursive: true, force: true });
    });
}

describe("local upgrade download trust boundary", () => {
    test("an opt-in local cache never bypasses pinned artifact verification", async () => {
        const cache = mkdtempSync(join(tmpdir(), "supacloud-admin-cache-"));
        const destination = mkdtempSync(join(tmpdir(), "supacloud-admin-cache-copy-"));
        const previous = process.env.SUPACLOUD_RELEASE_ASSET_CACHE_DIR;
        const cachedDirectory = join(cache, "cli", "cli", "v2.96.0");
        mkdirSync(cachedDirectory, { recursive: true });
        writeFileSync(join(cachedDirectory, "gh_2.96.0_linux_amd64.tar.gz"), "tampered cached bytes");
        process.env.SUPACLOUD_RELEASE_ASSET_CACHE_DIR = cache;
        try {
            await withFakeGithubCli("#!/usr/bin/env bash\nexit 42", async () => {
                await expect(downloadPinnedGithubCli(destination, "amd64"))
                    .rejects.toThrow("Pinned GitHub CLI archive SHA256 mismatch");
            });
        } finally {
            if (previous === undefined) delete process.env.SUPACLOUD_RELEASE_ASSET_CACHE_DIR;
            else process.env.SUPACLOUD_RELEASE_ASSET_CACHE_DIR = previous;
            rmSync(cache, { recursive: true, force: true });
            rmSync(destination, { recursive: true, force: true });
        }
    });

    test("local downloads honor transport proxies without changing release origin or verifier environment", async () => {
        const directory = mkdtempSync(join(tmpdir(), "supacloud-admin-proxy-"));
        const values = {
            HTTPS_PROXY: "http://127.0.0.1:7897",
            http_proxy: "http://127.0.0.1:7897",
            NO_PROXY: "localhost,127.0.0.1",
            GH_HOST: "github.enterprise.invalid",
            SUPACLOUD_GITHUB_PROXY: "https://mirror.invalid",
        };
        const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
        Object.assign(process.env, values);
        try {
            await withFakeGithubCli([
                "#!/usr/bin/env bash",
                "printf '%s\\n' \"${HTTPS_PROXY-unset}\" \"${http_proxy-unset}\" \"${NO_PROXY-unset}\" \"${GH_HOST-unset}\" \"${SUPACLOUD_GITHUB_PROXY-unset}\"",
            ].join("\n"), async () => {
                const destination = join(directory, "download");
                const result = await runGithubCliDownload(["release", "download"], destination, 1024, 5000);
                expect(result.exitCode).toBe(0);
                expect(readFileSync(destination, "utf8").trim().split("\n")).toEqual([
                    values.HTTPS_PROXY, values.http_proxy, values.NO_PROXY, "unset", "unset",
                ]);
                const verifier = await runGithubCli(["attestation", "verify"], 5000);
                expect(verifier.exitCode).toBe(0);
                expect(verifier.stdout.trim().split("\n")).toEqual(Array(5).fill("unset"));
            });
        } finally {
            for (const [key, value] of Object.entries(previous)) {
                if (value === undefined) delete process.env[key];
                else process.env[key] = value;
            }
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test("accepts only the exact official GitHub release asset path", () => {
        const official = `https://github.com/vibeunion/supacloud/releases/download/${RELEASE_TAG}/SUPACLOUD-RELEASE.json`;

        expect(parseGithubReleaseMetadata(releaseMetadata(official), RELEASE_TAG).assets[0]?.name)
            .toBe("SUPACLOUD-RELEASE.json");
        expect(() => parseGithubReleaseMetadata(
            releaseMetadata(`https://proxy.example.com/${RELEASE_TAG}/SUPACLOUD-RELEASE.json`), RELEASE_TAG,
        )).toThrow("approved official GitHub endpoint");
        expect(() => parseGithubReleaseMetadata(
            releaseMetadata(`https://github.com/zuohuadong/other/releases/download/${RELEASE_TAG}/SUPACLOUD-RELEASE.json`),
            RELEASE_TAG,
        )).toThrow("official GitHub release path");
    });

    test("serializes every GitHub attestation bundle as bounded JSONL input", () => {
        const serialized = serializeAttestationBundles({
            attestations: [{ bundle: { mediaType: "one" } }, { bundle: { mediaType: "two" } }],
        });

        expect(serialized).toBe('{"mediaType":"one"}\n{"mediaType":"two"}\n');
        expect(() => serializeAttestationBundles({ attestations: [] })).toThrow("did not contain attestations");
    });

    test("downloads only the exact legacy manifest attestation from its signed release asset", () => {
        const digest = "a".repeat(64);
        const currentRelease = parseGithubReleaseMetadata(releaseMetadata(
            `https://github.com/vibeunion/supacloud/releases/download/${RELEASE_TAG}/SUPACLOUD-RELEASE.json`,
        ), RELEASE_TAG);
        expect(manifestAttestationDownloadUrl(currentRelease, {
            repository: "vibeunion/supacloud",
        } as never, digest)).toBe(`https://api.github.com/repos/vibeunion/supacloud/attestations/sha256:${digest}`);

        const legacyTag = LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.tag;
        const legacyRelease = parseGithubReleaseMetadata({
            tag_name: legacyTag,
            draft: false,
            prerelease: false,
            assets: [{
                name: "SUPACLOUD-RELEASE.attestation.jsonl",
                browser_download_url: `https://github.com/vibeunion/supacloud/releases/download/${legacyTag}/SUPACLOUD-RELEASE.attestation.jsonl`,
            }],
        }, legacyTag);
        expect(manifestAttestationDownloadUrl(legacyRelease, {
            repository: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.repository,
        } as never, digest)).toBe(
            `https://github.com/vibeunion/supacloud/releases/download/${legacyTag}/SUPACLOUD-RELEASE.attestation.jsonl`,
        );
        expect(() => manifestAttestationDownloadUrl(legacyRelease, {
            repository: "untrusted/supacloud",
        } as never, digest)).toThrow("not supported");
    });

    test("counts the optional verifier archive against the shared bundle limit", () => {
        const componentFiles: LocalUpgradeFile[] = [{
            localPath: "/tmp/component",
            relativePath: "bundle/management-api/component",
            sha256: "0".repeat(64),
            size: RELEASE_BUNDLE_SIZE_LIMITS.total - 1,
        }];
        const verifierArchive: LocalUpgradeFile = {
            localPath: "/tmp/verifier",
            relativePath: "verifier/gh.tar.gz",
            sha256: "1".repeat(64),
            size: 2,
        };

        expect(() => assertLocalUpgradeBundleSize(componentFiles)).not.toThrow();
        expect(() => assertLocalUpgradeBundleSize([...componentFiles, verifierArchive])).toThrow("total size limit");
    });

    test("waits for every parallel bundle download before preserving the first failure", async () => {
        const firstFailure = new Error("management download failed");
        let resolveEdgeDownload: (files: LocalUpgradeFile[]) => void = () => {};
        const edgeDownload = new Promise<LocalUpgradeFile[]>((resolve) => { resolveEdgeDownload = resolve; });
        let completed = false;
        const settlement = settleLocalBundleDownloads([
            Promise.reject(firstFailure),
            edgeDownload,
            Promise.resolve(null),
        ]).catch((error: unknown) => {
            completed = true;
            return error;
        });

        await Bun.sleep(10);
        expect(completed).toBe(false);
        resolveEdgeDownload([]);
        expect(await settlement).toBe(firstFailure);
        expect(completed).toBe(true);
    });

    test("rejects a tampered target Management runner at the signed bundle boundary", () => {
        const directory = mkdtempSync(join(tmpdir(), "supacloud-admin-artifact-"));
        const artifactPath = join(directory, "supacloud-linux-amd64");
        const contents = "verified release artifact";
        writeFileSync(artifactPath, contents);
        const manifest = {
            artifacts: [{
                name: "supacloud-linux-amd64",
                size: Buffer.byteLength(contents),
                sha256: createHash("sha256").update(contents).digest("hex"),
            }],
        } as never;
        try {
            chmodSync(artifactPath, 0o600);
            expect(assertSignedArtifact(artifactPath, manifest)).toHaveLength(64);
            writeFileSync(artifactPath, "tampered release artifact");
            expect(() => assertSignedArtifact(artifactPath, manifest)).toThrow("signed release hashes");

            if (process.platform === "linux") {
                writeFileSync(artifactPath, contents);
                setFixtureMode(artifactPath, 0o4600);
                expect(() => assertSignedArtifact(artifactPath, manifest)).toThrow("exact mode 0600");
            }
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test("requires every strict offline verification flag from the local gh", async () => {
        await withFakeGithubCli([
            "#!/usr/bin/env bash",
            "printf '%s\\n' --bundle --signer-workflow --source-ref --source-digest --deny-self-hosted-runners --custom-trusted-root",
        ].join("\n"), async () => {
            await expect(assertLocalGithubVerifier()).resolves.toBeUndefined();
        });
    });

    test("rejects a local verifier without custom trusted-root support", async () => {
        await withFakeGithubCli([
            "#!/usr/bin/env bash",
            "printf '%s\\n' --bundle --signer-workflow --source-ref --source-digest --deny-self-hosted-runners",
        ].join("\n"), async () => {
            await expect(assertLocalGithubVerifier()).rejects.toThrow("current gh attestation verifier");
        });
    });

    test("downloads the pinned verifier through the required local GitHub CLI", async () => {
        const downloadDirectory = mkdtempSync(join(tmpdir(), "supacloud-admin-verifier-"));
        const argumentsPath = join(downloadDirectory, "arguments.txt");
        const environmentPath = join(downloadDirectory, "environment.txt");
        const previousArgumentsPath = process.env.SUPACLOUD_TEST_GH_ARGUMENTS;
        const previousEnvironmentPath = process.env.SUPACLOUD_TEST_GH_ENVIRONMENT;
        const previousGithubHost = process.env.GH_HOST;
        process.env.SUPACLOUD_TEST_GH_ARGUMENTS = argumentsPath;
        process.env.SUPACLOUD_TEST_GH_ENVIRONMENT = environmentPath;
        process.env.GH_HOST = "github.enterprise.invalid";
        try {
            await withFakeGithubCli([
                "#!/usr/bin/env bash",
                "printf '%s\\n' \"$@\" > \"$SUPACLOUD_TEST_GH_ARGUMENTS\"",
                "printf '%s' \"${GH_HOST-unset}\" > \"$SUPACLOUD_TEST_GH_ENVIRONMENT\"",
                "exit 42",
            ].join("\n"), async () => {
                await expect(downloadPinnedGithubCli(downloadDirectory, "amd64"))
                    .rejects.toThrow("GitHub release asset download failed");
            });
            expect(readFileSync(argumentsPath, "utf8").split("\n").filter(Boolean)).toEqual([
                "release", "download", "v2.96.0", "--repo", "github.com/cli/cli",
                "--pattern", "gh_2.96.0_linux_amd64.tar.gz", "--output", "-",
            ]);
            expect(readFileSync(environmentPath, "utf8")).toBe("unset");
        } finally {
            if (previousArgumentsPath === undefined) delete process.env.SUPACLOUD_TEST_GH_ARGUMENTS;
            else process.env.SUPACLOUD_TEST_GH_ARGUMENTS = previousArgumentsPath;
            if (previousEnvironmentPath === undefined) delete process.env.SUPACLOUD_TEST_GH_ENVIRONMENT;
            else process.env.SUPACLOUD_TEST_GH_ENVIRONMENT = previousEnvironmentPath;
            if (previousGithubHost === undefined) delete process.env.GH_HOST;
            else process.env.GH_HOST = previousGithubHost;
            rmSync(downloadDirectory, { recursive: true, force: true });
        }
    });

    test("rejects a verifier archive that the GitHub CLI downloads with the wrong digest", async () => {
        const downloadDirectory = mkdtempSync(join(tmpdir(), "supacloud-admin-verifier-"));
        try {
            await withFakeGithubCli([
                "#!/usr/bin/env bash",
                "printf 'tampered'",
            ].join("\n"), async () => {
                await expect(downloadPinnedGithubCli(downloadDirectory, "amd64"))
                    .rejects.toThrow("Pinned GitHub CLI archive SHA256 mismatch");
            });
        } finally {
            rmSync(downloadDirectory, { recursive: true, force: true });
        }
    });

    test("stops a GitHub CLI asset download when the stream exceeds its byte limit", async () => {
        const downloadDirectory = mkdtempSync(join(tmpdir(), "supacloud-admin-verifier-"));
        const destination = join(downloadDirectory, "asset.bin");
        try {
            await withFakeGithubCli([
                "#!/usr/bin/env bash",
                "printf '123456789'",
            ].join("\n"), async () => {
                await expect(runGithubCliDownload(["release", "download"], destination, 8, 5_000))
                    .rejects.toThrow("Download exceeded 8 bytes");
            });
            expect(() => statSync(destination)).toThrow();
        } finally {
            rmSync(downloadDirectory, { recursive: true, force: true });
        }
    });

    test("uses the same fixed trusted root for every local attestation verification", () => {
        const trustedRootPath = "/private/trusted_root.jsonl";
        const arguments_ = githubAttestationVerificationArguments({
            artifactPath: "/bundle/SUPACLOUD-RELEASE.json",
            bundlePath: "/bundle/SUPACLOUD-RELEASE.attestation.jsonl",
            trustedRootPath,
            manifest: { source: { commit: "a".repeat(40) } } as never,
        });

        expect(arguments_).toContain("--custom-trusted-root");
        expect(arguments_[arguments_.indexOf("--custom-trusted-root") + 1]).toBe(trustedRootPath);
        expect(arguments_.filter(argument => argument === "--custom-trusted-root")).toHaveLength(1);
    });

    test("binds the exact legacy Edge Runtime release to its pre-transfer attestation identity", () => {
        const arguments_ = githubAttestationVerificationArguments({
            artifactPath: "/bundle/SUPACLOUD-RELEASE.json",
            bundlePath: "/bundle/SUPACLOUD-RELEASE.attestation.jsonl",
            trustedRootPath: "/private/trusted_root.jsonl",
            manifest: {
                repository: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.repository,
                workflow: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.workflow,
                source: {
                    ref: "refs/heads/main",
                    commit: LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.sourceCommit,
                },
            } as never,
        });

        expect(arguments_).toContain(LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.repository);
        expect(arguments_).toContain(LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.workflow);
        expect(arguments_).toContain(LEGACY_EDGE_RUNTIME_RELEASE_IDENTITY.sourceCommit);
    });

    test("fails closed when the pinned local trusted root is missing, altered, linked, or too permissive", () => {
        const fixtureRoot = mkdtempSync(join(tmpdir(), "supacloud-admin-trusted-root-"));
        const trustedRootDirectory = join(fixtureRoot, "verification");
        const trustedRootPath = join(trustedRootDirectory, SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_FILENAME);
        mkdirSync(trustedRootDirectory, { mode: 0o700 });
        chmodSync(trustedRootDirectory, 0o700);
        try {
            expect(() => assertLocalTrustedRootDirectory(trustedRootDirectory)).toThrow("strict file allowlist");

            writeFileSync(trustedRootPath, SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_JSONL, { mode: 0o600 });
            chmodSync(trustedRootPath, 0o600);
            expect(assertLocalTrustedRootDirectory(trustedRootDirectory)).toBe(trustedRootPath);

            writeFileSync(trustedRootPath, `${SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_JSONL} `);
            expect(() => assertLocalTrustedRootDirectory(trustedRootDirectory)).toThrow("pinned size and digest");

            writeFileSync(trustedRootPath, SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_JSONL);
            chmodSync(trustedRootPath, 0o644);
            expect(() => assertLocalTrustedRootDirectory(trustedRootDirectory)).toThrow("exact mode 0600");

            rmSync(trustedRootPath);
            const linkedRoot = join(fixtureRoot, "linked-root.jsonl");
            writeFileSync(linkedRoot, SIGSTORE_PUBLIC_GOOD_TRUSTED_ROOT_JSONL, { mode: 0o600 });
            symlinkSync(linkedRoot, trustedRootPath);
            expect(() => assertLocalTrustedRootDirectory(trustedRootDirectory)).toThrow("without links");
        } finally {
            rmSync(fixtureRoot, { recursive: true, force: true });
        }
    });

    test("removes the prepared bundle layout when trusted-root setup fails", async () => {
        const existingLayouts = new Set(
            readdirSync(tmpdir()).filter(name => name.startsWith("supacloud-admin-upgrade-")),
        );
        const setupFailure = new Error("trusted-root setup failed");
        const trustedRootSetup = spyOn(sigstoreTrustedRoot, "withSigstoreVerificationDirectory")
            .mockRejectedValue(setupFailure);
        try {
            await withFakeGithubCli([
                "#!/usr/bin/env bash",
                "printf '%s\\n' --bundle --signer-workflow --source-ref --source-digest --deny-self-hosted-runners --custom-trusted-root",
            ].join("\n"), async () => {
                await expect(prepareLocalUpgradeBundle({
                    architecture: "amd64",
                    managementVersion: "0.50.33",
                    edgeRuntimeVersion: "0.16.9",
                    verifierProvisioning: "installed",
                })).rejects.toBe(setupFailure);
            });
        } finally {
            trustedRootSetup.mockRestore();
        }
        const leakedLayouts = readdirSync(tmpdir()).filter(name => (
            name.startsWith("supacloud-admin-upgrade-") && !existingLayouts.has(name)
        ));
        expect(leakedLayouts).toEqual([]);
    });

    test("rejects a local gh verifier carrying special permission bits", async () => {
        if (process.platform !== "linux") return;
        await withFakeGithubCli("#!/bin/sh\nexit 0\n", async () => {
            await expect(assertLocalGithubVerifier()).rejects.toThrow("special permission bits");
        }, 0o4700);
    });

    test("runs local GitHub CLI helpers under Node without Bun globals", async () => {
        const node = Bun.which("node");
        if (!node) return;
        const directory = mkdtempSync(join(tmpdir(), "supacloud-admin-node-runtime-"));
        try {
            writeFileSync(join(directory, "package.json"), JSON.stringify({ type: "module" }));
            const build = await Bun.build({
                entrypoints: [join(import.meta.dir, "local-upgrade-bundle.ts")],
                conditions: ["supacloud-source"],
                target: "node",
                format: "esm",
                outdir: directory,
            });
            expect(build.success).toBe(true);
            const output = build.outputs.find(artifact => artifact.kind === "entry-point");
            if (!output) {
                throw new Error("Expected Bun.build entry-point output");
            }
            const destination = join(directory, "download.bin");
            const source = [
                `import { readFileSync } from "node:fs";`,
                `import { runGithubCli, runGithubCliDownload } from ${JSON.stringify(pathToFileURL(output.path).href)};`,
                `const verify = await runGithubCli(["attestation", "verify"], 5000);`,
                `const download = await runGithubCliDownload(["release", "download"], ${JSON.stringify(destination)}, 1024, 5000);`,
                `console.log(JSON.stringify({ verify, download, downloaded: readFileSync(${JSON.stringify(destination)}, "utf8") }));`,
            ].join("\n");
            await withFakeGithubCli([
                "#!/usr/bin/env bash",
                "if [ \"$1\" = \"release\" ]; then printf 'node-download'; else printf 'node-cli'; fi",
            ].join("\n"), async () => {
                const execution = Bun.spawnSync([node, "--input-type=module", "-e", source], {
                    env: { ...process.env },
                    stdout: "pipe",
                    stderr: "pipe",
                });
                expect(execution.exitCode, execution.stderr.toString()).toBe(0);
                const result = JSON.parse(execution.stdout.toString());
                expect(result.verify).toEqual({ exitCode: 0, stdout: "node-cli", stderr: "" });
                expect(result.download).toEqual({ exitCode: 0, stdout: "", stderr: "" });
                expect(result.downloaded).toBe("node-download");
            });
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    test("waits for a timed-out gh process to exit after the kill grace", async () => {
        await withFakeGithubCli([
            "#!/usr/bin/env node",
            "process.on('SIGTERM', () => {});",
            "console.log(process.pid);",
            "setInterval(() => {}, 1000);",
        ].join("\n"), async () => {
            const execution = await runGithubCli(["hang"], 1_500);
            const pid = Number(execution.stdout.trim());

            expect(execution.exitCode).toBe(124);
            expect(Number.isSafeInteger(pid) && pid > 1).toBe(true);
            expect(Bun.spawnSync(["kill", "-0", String(pid)]).exitCode).not.toBe(0);
        });
    });

    test("bundled management release allowlist includes candle assets in sorted order", () => {
        const assets = releaseAssetNames("management-api");
        expect(assets).toEqual([...assets].sort());
        expect(assets).toContain("supacloud-image-candle-linux-amd64");
        expect(assets).toContain("supacloud-image-candle-linux-arm64");
    });
});
