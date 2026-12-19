#!/usr/bin/env bun
/**
 * SupaCloud Air-Gapped Offline Bundle Builder (`scripts/build_offline_bundle.ts`)
 *
 * Builds cryptographically signed (Ed25519) + SHA-256 verified self-contained
 * Linux offline delivery archives (`amd64` / `arm64`) targeting Debian, Ubuntu,
 * RHEL/Rocky/AlmaLinux, openEuler, Anolis OS, and OpenCloudOS:
 *   - Core Full Bundle:     supacloud-offline-v<ver>-linux-<arch>.tar.{xz,gz}
 *   - Self-extracting:      supacloud-offline-v<ver>-linux-<arch>.run (xz payload + embedded static unxz)
 *   - Optional Add-on Pack: addon-<id>-v<ver>-linux-<arch>.tar.{xz,gz}
 *   - Hotfix Component:     patch-<comp>-v<ver>-linux-<arch>.tar.{xz,gz}
 */

import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { chmod, copyFile, link, lstat, mkdir, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  CORE_OFFLINE_COMPONENTS,
  OFFLINE_BUNDLE_MANIFEST_FILENAME,
  OFFLINE_BUNDLE_SIGNATURE_FILENAME,
  OPTIONAL_OFFLINE_ADDONS,
  SUPPORTED_LINUX_DISTRO_FAMILIES,
  classifyComponentUpgradeRisk,
  renderPortableBinarySystemdUnit,
  renderPortableContainerSystemdUnit,
  resolveSystemdAfterUnitsForDatabaseMode,
  signOfflineBundleManifest,
  verifyOfflineBundleManifestSignature,
  type CoreOfflineComponent,
  type OfflineArchitecture,
  type OfflineArtifactDeliveryKind,
  type OfflineBundleKind,
  type OfflineBundleManifest,
  type OfflineComponentEntry,
} from "../packages/delivery/src/offline-bundle";

export type ArchiveCompression = "xz" | "gzip";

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
  compression?: ArchiveCompression;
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

const CORE_ARTIFACT_SPECS: Readonly<
  Record<
    CoreOfflineComponent,
    {
      relativePath: string;
      deliveryKind: OfflineArtifactDeliveryKind;
      defaultVersion: string;
      systemdUnit: string;
    }
  >
> = {
  postgres: {
    relativePath: "core/images/supacloud-postgres-19.oci.tar",
    deliveryKind: "oci-image-archive",
    defaultVersion: "19.0.0",
    systemdUnit: "supacloud-postgres.service",
  },
  postrust: {
    relativePath: "core/bin/postrust",
    deliveryKind: "native-binary",
    defaultVersion: "3.5.0+supacloud.1",
    systemdUnit: "supacloud-postrust.service",
  },
  gotrue: {
    relativePath: "core/bin/gotrue",
    deliveryKind: "native-binary",
    defaultVersion: "2.199.0",
    systemdUnit: "supacloud-gotrue.service",
  },
  "realtime-gateway": {
    relativePath: "core/bin/supacloud-realtime-gateway",
    deliveryKind: "native-binary",
    defaultVersion: "0.159.0",
    systemdUnit: "supacloud-realtime-gateway.service",
  },
  "edge-gateway": {
    relativePath: "core/bin/supacloud-edge-gateway",
    deliveryKind: "native-binary",
    defaultVersion: "0.159.0",
    systemdUnit: "supacloud-edge-gateway.service",
  },
  "management-api": {
    relativePath: "core/bin/supacloud",
    deliveryKind: "native-binary",
    defaultVersion: "0.159.0",
    systemdUnit: "supacloud.service",
  },
  "edge-runtime": {
    relativePath: "core/bin/supacloud-edge-runtime",
    deliveryKind: "native-binary",
    defaultVersion: "0.45.1",
    systemdUnit: "supacloud-edge-runtime.service",
  },
  "pgredis-runtime": {
    relativePath: "core/bin/supacloud-pgredis-runtime",
    deliveryKind: "native-binary",
    defaultVersion: "0.17.0",
    systemdUnit: "supacloud-pgredis-runtime.service",
  },
  "image-gateway": {
    relativePath: "core/bin/supacloud-image",
    deliveryKind: "native-binary",
    defaultVersion: "0.159.0",
    systemdUnit: "supacloud-image.service",
  },
  "jit-gateway": {
    relativePath: "core/bin/supacloud-jit-gateway",
    deliveryKind: "native-binary",
    defaultVersion: "0.159.0",
    systemdUnit: "supacloud-jit-gateway.service",
  },
  opsd: {
    relativePath: "core/bin/supacloud-opsd",
    deliveryKind: "native-binary",
    defaultVersion: "0.159.0",
    systemdUnit: "supacloud-opsd.service",
  },
  "data-gateway": {
    relativePath: "core/bin/supacloud-data-gateway",
    deliveryKind: "native-binary",
    defaultVersion: "0.159.0",
    systemdUnit: "supacloud-data-gateway.service",
  },
  "worker-supervisor": {
    relativePath: "core/bin/supacloud-worker-supervisor",
    deliveryKind: "native-binary",
    defaultVersion: "0.159.0",
    systemdUnit: "supacloud-worker-supervisor.service",
  },
  "victoria-logs": {
    relativePath: "core/bin/victoria-logs-prod",
    deliveryKind: "native-binary",
    defaultVersion: "1.52.0",
    systemdUnit: "supacloud-victorialogs.service",
  },
  "web-console": {
    relativePath: "core/web-console/dist.tar",
    deliveryKind: "static-web-archive",
    defaultVersion: "0.67.0",
    systemdUnit: "supacloud.service",
  },
};

const OFFLINE_IMAGE_ONNX_COMPONENT_ID = "image-gateway-onnx";

const EXTRA_CORE_ARTIFACT_SPECS: Readonly<
  Record<
    typeof OFFLINE_IMAGE_ONNX_COMPONENT_ID,
    {
      relativePath: string;
      deliveryKind: OfflineArtifactDeliveryKind;
      defaultVersion: string;
      systemdUnit: string;
    }
  >
> = {
  [OFFLINE_IMAGE_ONNX_COMPONENT_ID]: {
    relativePath: "core/bin/supacloud-image-onnx",
    deliveryKind: "native-binary",
    defaultVersion: "0.159.0",
    systemdUnit: "supacloud-image.service",
  },
};

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function detectCommandAvailable(command: string, args: readonly string[]): Promise<boolean> {
  const proc = Bun.spawn([command, ...args], { stdout: "ignore", stderr: "ignore" });
  return (await proc.exited) === 0;
}

async function detectXzAvailable(): Promise<boolean> {
  return detectCommandAvailable("xz", ["--version"]);
}

const SELF_EXTRACT_STUB_TEMPLATE_PATH = path.join(import.meta.dir, "offline_bundle_self_extract.sh.in");

async function writeSelfExtractingBundle(options: {
  bundleId: string;
  archivePath: string;
  archiveSha256: string;
  unxzPath: string;
  outputDir: string;
}): Promise<{
  runFileName: string;
  runPath: string;
  runSha256: string;
  runSizeBytes: number;
  metadataPath: string;
  unxzSha256: string;
}> {
  const helperRaw = new Uint8Array(await readFile(options.unxzPath));
  if (helperRaw.byteLength === 0) {
    throw new Error(`Embedded unxz helper is empty: ${options.unxzPath}`);
  }
  const archiveRaw = new Uint8Array(await readFile(options.archivePath));
  if (archiveRaw.byteLength === 0) {
    throw new Error(`Offline bundle archive is empty: ${options.archivePath}`);
  }
  if (!/^[A-Za-z0-9._+-]+$/.test(options.bundleId)) {
    throw new Error(`Unsafe bundle id for self-extracting stub: ${options.bundleId}`);
  }
  const helperSha256 = sha256Hex(helperRaw);
  const template = await readFile(SELF_EXTRACT_STUB_TEMPLATE_PATH, "utf8");
  const placeholder = (name: string) => `@${name}@`;
  let stubText = template
    .replaceAll(placeholder("BUNDLE_ID"), options.bundleId)
    .replaceAll(placeholder("UNXZ_SHA256"), helperSha256);
  for (const name of ["UNXZ_OFFSET", "UNXZ_SIZE", "ARCHIVE_OFFSET"]) {
    stubText = stubText.replaceAll(placeholder(name), "00000000000000000000");
  }
  const sizedStub = Buffer.from(stubText, "utf8");
  const helperOffset = sizedStub.byteLength;
  const archiveOffset = helperOffset + helperRaw.byteLength;
  const replacements: Record<string, number> = {
    UNXZ_OFFSET: helperOffset + 1,
    UNXZ_SIZE: helperRaw.byteLength,
    ARCHIVE_OFFSET: archiveOffset + 1,
  };
  for (const [name, value] of Object.entries(replacements)) {
    const pinned = String(value);
    if (pinned.length > 20) throw new Error(`Self-extracting ${name} exceeds 20 digits`);
    const pattern = new RegExp(`^${name}=0{20}$`, "m");
    if (!pattern.test(stubText)) throw new Error(`Self-extracting stub is missing placeholder ${name}`);
    stubText = stubText.replace(pattern, `${name}=${pinned.padStart(20, "0")}`);
  }
  const stubRaw = Buffer.from(stubText, "utf8");
  if (stubRaw.byteLength !== sizedStub.byteLength) {
    throw new Error("Self-extracting stub length changed after offset substitution");
  }
  const runFileName = `${options.bundleId}.run`;
  const runPath = path.join(options.outputDir, runFileName);
  const runRaw = Buffer.concat([stubRaw, Buffer.from(helperRaw), Buffer.from(archiveRaw)]);
  await writeFile(runPath, runRaw, { mode: 0o755 });
  await chmod(runPath, 0o755);
  const runSha256 = sha256Hex(runRaw);
  await writeFile(`${runPath}.sha256`, `${runSha256}  ${runFileName}
`, "utf8");
  const metadataPath = path.join(options.outputDir, `${runFileName}.json`);
  const metadata = {
    schema: "supacloud.offline-self-extracting.v1",
    bundle_id: options.bundleId,
    file_name: runFileName,
    sha256: runSha256,
    size_bytes: runRaw.byteLength,
    archive: {
      file_name: path.basename(options.archivePath),
      sha256: options.archiveSha256,
      size_bytes: archiveRaw.byteLength,
    },
    helper: {
      file_name: "unxz",
      sha256: helperSha256,
      size_bytes: helperRaw.byteLength,
      source: "xz-utils 5.8.4 (static musl build)",
      license: "0BSD",
    },
  };
  await writeFile(metadataPath, `${JSON.stringify(metadata, null, 2)}
`, "utf8");
  return { runFileName, runPath, runSha256, runSizeBytes: runRaw.byteLength, metadataPath, unxzSha256: helperSha256 };
}

async function resolveGitHeadCommit(repoRoot: string): Promise<string> {
  const proc = Bun.spawn(["git", "rev-parse", "HEAD"], {
    cwd: repoRoot,
    stdout: "pipe",
    stderr: "ignore",
  });
  if ((await proc.exited) === 0) {
    const out = (await new Response(proc.stdout).text()).trim();
    if (/^[a-f0-9]{40}$/.test(out)) return out;
  }
  return "0000000000000000000000000000000000000000";
}

async function collectRelativeFiles(rootDir: string, currentDir = rootDir): Promise<string[]> {
  const entries = await readdir(currentDir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const abs = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectRelativeFiles(rootDir, abs)));
    } else if (entry.isFile()) {
      results.push(path.relative(rootDir, abs).split(path.sep).join("/"));
    }
  }
  results.sort();
  return results;
}

async function materializeComponentFile(options: {
  stagingDir: string;
  relativePath: string;
  artifactsSourceDir: string | undefined;
  syntheticSmoke: boolean;
  componentId: string;
  version: string;
  architecture: OfflineArchitecture;
  dedupBinByHash?: Map<string, string>;
}): Promise<{ sha256: string; sizeBytes: number }> {
  const targetPath = path.join(options.stagingDir, options.relativePath);
  await mkdir(path.dirname(targetPath), { recursive: true });

  if (options.artifactsSourceDir) {
    const candidatePath = path.join(options.artifactsSourceDir, options.relativePath);
    const stat = await lstat(candidatePath).catch(() => null);
    if (stat?.isFile()) {
      const raw = new Uint8Array(await readFile(candidatePath));
      const sha256 = sha256Hex(raw);
      const sizeBytes = raw.byteLength;
      const dedupKey = `${sha256}:${sizeBytes}`;
      const existingBinPath =
        options.relativePath.includes("/bin/") && options.dedupBinByHash
          ? options.dedupBinByHash.get(dedupKey)
          : undefined;
      if (existingBinPath && existingBinPath !== targetPath) {
        await unlink(targetPath).catch(() => undefined);
        const linked = await link(existingBinPath, targetPath)
          .then(() => true)
          .catch(() => false);
        if (!linked) {
          await copyFile(candidatePath, targetPath);
          await chmod(targetPath, 0o755);
        }
      } else {
        await copyFile(candidatePath, targetPath);
        if (options.relativePath.includes("/bin/")) {
          await chmod(targetPath, 0o755);
          options.dedupBinByHash?.set(dedupKey, targetPath);
        }
      }
      return { sha256, sizeBytes };
    }
    if (!options.syntheticSmoke) {
      throw new Error(
        `Missing required build artifact '${options.relativePath}' in ${options.artifactsSourceDir} (pass --synthetic-smoke only for CI dry-run verification)`,
      );
    }
  } else if (!options.syntheticSmoke) {
    throw new Error(
      `Either artifactsSourceDir or syntheticSmoke=true is required to materialize '${options.componentId}'`,
    );
  }

  const stubPayload = Buffer.from(
    `#!/usr/bin/env sh\n# SupaCloud CI Smoke Artifact: ${options.componentId} v${options.version} (${options.architecture})\necho "${options.componentId} ${options.version} (${options.architecture})"\n`,
    "utf8",
  );
  await writeFile(targetPath, stubPayload, { mode: options.relativePath.includes("/bin/") ? 0o755 : 0o644 });
  return { sha256: sha256Hex(stubPayload), sizeBytes: stubPayload.byteLength };
}

async function writePortableSystemdTemplates(stagingDir: string, releaseVersion: string): Promise<void> {
  const systemdDir = path.join(stagingDir, "systemd");
  const externalSystemdDir = path.join(systemdDir, "external");
  await mkdir(externalSystemdDir, { recursive: true });

  const pgUnit = renderPortableContainerSystemdUnit({
    unitName: "supacloud-postgres.service",
    description: `SupaCloud PostgreSQL 19 Container Service (v${releaseVersion})`,
    runtimeExecutable: "/usr/bin/podman",
    containerName: "supacloud-db",
    imageRef: "localhost/supacloud-postgres:19",
    networkName: "supacloud",
    envFiles: ["/etc/supabase/install.env"],
    volumes: [{ hostPath: "/var/lib/supacloud/pgdata", containerPath: "/var/lib/postgresql/data" }],
    publishedPorts: [{ hostIp: "127.0.0.1", hostPort: 5432, containerPort: 5432 }],
    selinuxVolumeFlag: ":Z",
  });

  const bundledAfter = resolveSystemdAfterUnitsForDatabaseMode("bundled");
  const externalAfter = resolveSystemdAfterUnitsForDatabaseMode("external");

  const apiUnit = renderPortableBinarySystemdUnit({
    unitName: "supacloud.service",
    description: `SupaCloud Management API Control Plane (v${releaseVersion})`,
    executablePath: "/opt/supacloud/current/core/bin/supacloud",
    workingDirectory: "/opt/supacloud/current",
    envFile: "/etc/supabase/config.env",
    afterUnits: bundledAfter,
  });

  const postrustUnit = renderPortableBinarySystemdUnit({
    unitName: "supacloud-postrust.service",
    description: "SupaCloud Postrust Data API Gateway",
    executablePath: "/opt/supacloud/current/core/bin/postrust",
    envFile: "/etc/supabase/postrust.env",
    afterUnits: bundledAfter,
  });

  const externalApiUnit = renderPortableBinarySystemdUnit({
    unitName: "supacloud.service",
    description: `SupaCloud Management API Control Plane (v${releaseVersion}, External PostgreSQL)`,
    executablePath: "/opt/supacloud/current/core/bin/supacloud",
    workingDirectory: "/opt/supacloud/current",
    envFile: "/etc/supabase/config.env",
    afterUnits: externalAfter,
  });

  const externalPostrustUnit = renderPortableBinarySystemdUnit({
    unitName: "supacloud-postrust.service",
    description: "SupaCloud Postrust Data API Gateway (External PostgreSQL)",
    executablePath: "/opt/supacloud/current/core/bin/postrust",
    envFile: "/etc/supabase/postrust.env",
    afterUnits: externalAfter,
  });

  await writeFile(path.join(systemdDir, "supacloud-postgres.service"), pgUnit, "utf8");
  await writeFile(path.join(systemdDir, "supacloud.service"), apiUnit, "utf8");
  await writeFile(path.join(systemdDir, "supacloud-postrust.service"), postrustUnit, "utf8");
  await writeFile(path.join(externalSystemdDir, "supacloud.service"), externalApiUnit, "utf8");
  await writeFile(path.join(externalSystemdDir, "supacloud-postrust.service"), externalPostrustUnit, "utf8");
}

export async function buildOfflineBundle(
  options: BuildOfflineBundleOptions,
): Promise<BuiltOfflineBundleArtifact> {
  const repoRoot = path.resolve(options.repoRoot ?? path.join(import.meta.dir, ".."));
  const outputDir = path.resolve(options.outputDir);
  await mkdir(outputDir, { recursive: true });

  const sourceCommit = options.sourceCommit ?? (await resolveGitHeadCommit(repoRoot));
  const minGlibcVersion = options.minGlibcVersion ?? "2.28";
  const syntheticSmoke = options.syntheticSmoke ?? false;

  const compression: ArchiveCompression =
    options.compression ?? ((await detectXzAvailable()) ? "xz" : "gzip");

  const privateKeyPem = options.signingPrivateKeyPem ?? process.env["SUPACLOUD_OFFLINE_SIGNING_PRIVATE_KEY_PEM"] ?? "";
  if (!privateKeyPem.trim()) {
    throw new Error(
      "Offline bundle signing requires an Ed25519 private key via signingPrivateKeyPem or SUPACLOUD_OFFLINE_SIGNING_PRIVATE_KEY_PEM; refusing to generate an undisclosed ephemeral key",
    );
  }
  let derivedPublicKeyPem: string;
  try {
    derivedPublicKeyPem = createPublicKey(createPrivateKey(privateKeyPem))
      .export({ format: "pem", type: "spki" })
      .toString();
  } catch (error: unknown) {
    throw new Error(
      `Invalid offline bundle Ed25519 signing private key: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const configuredPublicKeyPem =
    options.signingPublicKeyPem ?? process.env["SUPACLOUD_OFFLINE_SIGNING_PUBLIC_KEY_PEM"] ?? "";
  if (configuredPublicKeyPem.trim() && configuredPublicKeyPem.trim() !== derivedPublicKeyPem.trim()) {
    throw new Error("Configured offline bundle signing public key does not match the private key");
  }
  const publicKeyPem = derivedPublicKeyPem;
  const supportsArm64_64kPage = options.arm64_64k_page_verified === true;

  const safeVerSlug = options.releaseVersion.toLowerCase().replace(/[^a-z0-9._-]/g, "-");
  let bundleId = "";
  if (options.kind === "core") {
    bundleId = `supacloud-offline-v${safeVerSlug}-linux-${options.architecture}`;
  } else if (options.kind === "addon") {
    if (!options.addonId || !(OPTIONAL_OFFLINE_ADDONS as readonly string[]).includes(options.addonId)) {
      throw new Error(`Addon build requires valid addonId (${OPTIONAL_OFFLINE_ADDONS.join(", ")})`);
    }
    bundleId = `${options.addonId}-v${safeVerSlug}-linux-${options.architecture}`;
  } else {
    if (!options.targetComponent) {
      throw new Error("Patch build requires targetComponent");
    }
    bundleId = `patch-${options.targetComponent}-v${safeVerSlug}-linux-${options.architecture}`;
  }

  const stagingRoot = path.join(outputDir, `.staging-${bundleId}-${Date.now()}`);
  await rm(stagingRoot, { recursive: true, force: true });
  await mkdir(stagingRoot, { recursive: true });

  try {
    const components: OfflineComponentEntry[] = [];
    let totalUnpackedBytes = 0;

    if (options.kind === "core") {
      const dedupBinByHash = new Map<string, string>();
      for (const id of CORE_OFFLINE_COMPONENTS) {
        const spec = CORE_ARTIFACT_SPECS[id];
        const compVer =
          id === "management-api" ||
          id === "realtime-gateway" ||
          id === "image-gateway" ||
          id === "jit-gateway" ||
          id === "opsd" ||
          id === "data-gateway" ||
          id === "worker-supervisor" || id === "edge-gateway"
            ? options.releaseVersion
            : spec.defaultVersion;
        const riskClass = classifyComponentUpgradeRisk(id);
        const materialized = await materializeComponentFile({
          stagingDir: stagingRoot,
          relativePath: spec.relativePath,
          artifactsSourceDir: options.artifactsSourceDir,
          syntheticSmoke,
          componentId: id,
          version: compVer,
          architecture: options.architecture,
          dedupBinByHash,
        });
        totalUnpackedBytes += materialized.sizeBytes;
        components.push({
          id,
          version: compVer,
          category: "core",
          delivery_kind: spec.deliveryKind,
          upgrade_class: riskClass,
          relative_path: spec.relativePath,
          sha256: materialized.sha256,
          size_bytes: materialized.sizeBytes,
          requires_db_backup: riskClass === "class-b",
          supports_arm64_64k_page: supportsArm64_64kPage,
          systemd_unit: spec.systemdUnit,
        });
      }

      {
        const spec = EXTRA_CORE_ARTIFACT_SPECS[OFFLINE_IMAGE_ONNX_COMPONENT_ID];
        const materialized = await materializeComponentFile({
          stagingDir: stagingRoot,
          relativePath: spec.relativePath,
          artifactsSourceDir: options.artifactsSourceDir,
          syntheticSmoke,
          componentId: OFFLINE_IMAGE_ONNX_COMPONENT_ID,
          version: options.releaseVersion,
          architecture: options.architecture,
        });
        totalUnpackedBytes += materialized.sizeBytes;
        components.push({
          id: OFFLINE_IMAGE_ONNX_COMPONENT_ID,
          version: options.releaseVersion,
          category: "core",
          delivery_kind: spec.deliveryKind,
          upgrade_class: "class-a",
          relative_path: spec.relativePath,
          sha256: materialized.sha256,
          size_bytes: materialized.sizeBytes,
          requires_db_backup: false,
          supports_arm64_64k_page: supportsArm64_64kPage,
          systemd_unit: spec.systemdUnit,
        });
      }

      // Bundle OneinStack-style install.sh, bin/supacloudctl, addons/ slot, and portable systemd units
      await mkdir(path.join(stagingRoot, "bin"), { recursive: true });
      await mkdir(path.join(stagingRoot, "addons"), { recursive: true });
      await copyFile(
        path.join(repoRoot, "scripts", "supacloudctl.sh"),
        path.join(stagingRoot, "bin", "supacloudctl"),
      );
      await chmod(path.join(stagingRoot, "bin", "supacloudctl"), 0o755);

      const installEntry = [
        "#!/usr/bin/env bash",
        "set -euo pipefail",
        'DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"',
        'exec "$DIR/bin/supacloudctl" install --offline "$@"',
        "",
      ].join("\n");
      await writeFile(path.join(stagingRoot, "install.sh"), installEntry, { mode: 0o755 });

      await writeFile(
        path.join(stagingRoot, "addons", "README.txt"),
        "Drop optional addon-*.tar.xz or addon-*.tar.gz packages into this directory before running ./install.sh to auto-install them.\n",
        "utf8",
      );

      const exampleYaml = [
        "# Reproducible SupaCloud Air-Gapped Offline Install Plan",
        "schema: supacloud.offline-install-plan.v1",
        '# Default: "podman" (bundled PostgreSQL). Set to "external" to connect an existing PostgreSQL cluster.',
        'profile: "podman"',
        'sizing_tier: "department"',
        "database:",
        '  mode: "bundled" # bundled (default) | external',
        '  local_service: "supacloud-postgres.service"',
        '  # When mode: "external", local supacloud-postgres.service is skipped and SUPACLOUD_DATABASE_URL is persisted in /etc/supabase/install.env:',
        '  # host: "127.0.0.1"',
        "  # port: 5432",
        '  # database: "postgres"',
        '  # username: "postgres"',
        '  # sslmode: "prefer"',
        "network:",
        '  internal_ip: "127.0.0.1"',
        '  api_domain: "api.localhost"',
        '  studio_domain: "studio.localhost"',
        "addons: []",
        "",
      ].join("\n");
      await writeFile(path.join(stagingRoot, "supacloud.install.example.yaml"), exampleYaml, "utf8");
      await writePortableSystemdTemplates(stagingRoot, options.releaseVersion);
    } else if (options.kind === "addon" && options.addonId) {
      const relPath = `addons/${options.addonId}/payload.tar`;
      const materialized = await materializeComponentFile({
        stagingDir: stagingRoot,
        relativePath: relPath,
        artifactsSourceDir: options.artifactsSourceDir,
        syntheticSmoke,
        componentId: options.addonId,
        version: options.releaseVersion,
        architecture: options.architecture,
      });
      totalUnpackedBytes += materialized.sizeBytes;
      components.push({
        id: options.addonId,
        version: options.releaseVersion,
        category: "addon",
        delivery_kind: "addon-archive",
        upgrade_class: "class-a",
        relative_path: relPath,
        sha256: materialized.sha256,
        size_bytes: materialized.sizeBytes,
        requires_db_backup: false,
        supports_arm64_64k_page: supportsArm64_64kPage,
      });
    } else if (options.kind === "patch" && options.targetComponent) {
      const coreKey = options.targetComponent as CoreOfflineComponent;
      const spec =
        CORE_ARTIFACT_SPECS[coreKey] ??
        EXTRA_CORE_ARTIFACT_SPECS[options.targetComponent as keyof typeof EXTRA_CORE_ARTIFACT_SPECS];
      const relPath = spec ? spec.relativePath : `core/bin/${options.targetComponent}`;
      const riskClass = classifyComponentUpgradeRisk(options.targetComponent);
      const materialized = await materializeComponentFile({
        stagingDir: stagingRoot,
        relativePath: relPath,
        artifactsSourceDir: options.artifactsSourceDir,
        syntheticSmoke,
        componentId: options.targetComponent,
        version: options.releaseVersion,
        architecture: options.architecture,
      });
      totalUnpackedBytes += materialized.sizeBytes;
      components.push({
        id: options.targetComponent,
        version: options.releaseVersion,
        category: "core",
        delivery_kind: spec ? spec.deliveryKind : "native-binary",
        upgrade_class: riskClass,
        relative_path: relPath,
        sha256: materialized.sha256,
        size_bytes: materialized.sizeBytes,
        requires_db_backup: riskClass === "class-b",
        supports_arm64_64k_page: supportsArm64_64kPage,
        ...(spec ? { systemd_unit: spec.systemdUnit } : {}),
      });
    }

    const manifest: OfflineBundleManifest = {
      schema: "supacloud.offline-bundle-manifest.v1",
      bundle_id: bundleId,
      bundle_kind: options.kind,
      release_version: options.releaseVersion,
      architecture: options.architecture,
      built_at: new Date().toISOString(),
      source_commit: sourceCommit,
      min_glibc_version: minGlibcVersion,
      supported_distro_families: [...SUPPORTED_LINUX_DISTRO_FAMILIES],
      ...(options.addonId ? { addon_id: options.addonId } : {}),
      ...(options.targetComponent ? { target_component: options.targetComponent } : {}),
      total_unpacked_bytes: totalUnpackedBytes,
      components,
    };

    const signatureBase64 = signOfflineBundleManifest(manifest, privateKeyPem);
    if (publicKeyPem && !verifyOfflineBundleManifestSignature(manifest, signatureBase64, publicKeyPem)) {
      throw new Error("Self-check failed: generated Ed25519 signature did not verify against public key");
    }

    await writeFile(
      path.join(stagingRoot, OFFLINE_BUNDLE_MANIFEST_FILENAME),
      `${JSON.stringify(manifest, null, 2)}\n`,
      "utf8",
    );
    await writeFile(path.join(stagingRoot, OFFLINE_BUNDLE_SIGNATURE_FILENAME), `${signatureBase64}\n`, "utf8");

    const allFiles = await collectRelativeFiles(stagingRoot);
    const checksumLines: string[] = [];
    for (const rel of allFiles) {
      if (rel === "SHA256SUMS") continue;
      const digest = sha256Hex(new Uint8Array(await readFile(path.join(stagingRoot, rel))));
      checksumLines.push(`${digest}  ${rel}`);
    }
    await writeFile(path.join(stagingRoot, "SHA256SUMS"), `${checksumLines.join("\n")}\n`, "utf8");

    const ext = compression === "xz" ? "tar.xz" : "tar.gz";
    const archiveFileName = `${bundleId}.${ext}`;
    const archivePath = path.join(outputDir, archiveFileName);
    const membersToPack = [...allFiles, "SHA256SUMS"];
    const tarArgs =
      compression === "xz"
        ? ["tar", "--xz", "-cf", archivePath, "-C", stagingRoot, ...membersToPack]
        : ["tar", "-czf", archivePath, "-C", stagingRoot, ...membersToPack];

    const tarProc = Bun.spawn(tarArgs, { stdout: "pipe", stderr: "pipe" });
    const exitCode = await tarProc.exited;
    if (exitCode !== 0) {
      const stderr = await new Response(tarProc.stderr).text();
      throw new Error(`Failed to pack offline bundle (${archiveFileName}): ${stderr}`);
    }

    const archiveRaw = new Uint8Array(await readFile(archivePath));
    const archiveSha256 = sha256Hex(archiveRaw);
    await writeFile(`${archivePath}.sha256`, `${archiveSha256}  ${archiveFileName}\n`, "utf8");

    const selfExtracting =
      compression === "xz" && options.kind === "core" && options.unxzPath
        ? await writeSelfExtractingBundle({
          bundleId,
          archivePath,
          archiveSha256,
          unxzPath: options.unxzPath,
          outputDir,
        })
        : null;

    return {
      bundleId,
      bundleKind: options.kind,
      archiveFileName,
      archivePath,
      archiveSha256,
      archiveSizeBytes: archiveRaw.byteLength,
      manifest,
      signatureBase64,
      publicKeyPem,
      ...(selfExtracting
        ? {
          selfExtractingFileName: selfExtracting.runFileName,
          selfExtractingPath: selfExtracting.runPath,
          selfExtractingSha256: selfExtracting.runSha256,
          selfExtractingSizeBytes: selfExtracting.runSizeBytes,
          selfExtractingMetadataPath: selfExtracting.metadataPath,
          unxzSha256: selfExtracting.unxzSha256,
        }
        : {}),
    };
  } finally {
    await rm(stagingRoot, { recursive: true, force: true });
  }
}

function readCliFlag(args: readonly string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  if (idx >= 0 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

if (import.meta.main) {
  const cliArgs = process.argv.slice(2);
  const kind = (readCliFlag(cliArgs, "--kind") ?? "core") as OfflineBundleKind;
  const releaseVersion = readCliFlag(cliArgs, "--version") ?? "0.159.0";
  const architecture = (readCliFlag(cliArgs, "--arch") ?? "amd64") as OfflineArchitecture;
  const outputDir = readCliFlag(cliArgs, "--output-dir") ?? path.resolve(process.cwd(), "dist/offline-bundles");
  const artifactsSourceDir = readCliFlag(cliArgs, "--artifacts-dir");
  const addonId = readCliFlag(cliArgs, "--addon-id");
  const targetComponent = readCliFlag(cliArgs, "--target-component");
  const compressionFlag = readCliFlag(cliArgs, "--compression") as ArchiveCompression | undefined;
  const unxzPath = readCliFlag(cliArgs, "--unxz") ?? process.env["SUPACLOUD_OFFLINE_UNXZ_PATH"];
  const syntheticSmoke = cliArgs.includes("--synthetic-smoke");
  const arm64_64k_page_verified = cliArgs.includes("--arm64-64k-page-verified");

  const built = await buildOfflineBundle({
    kind,
    releaseVersion,
    architecture,
    outputDir,
    ...(artifactsSourceDir ? { artifactsSourceDir } : {}),
    ...(addonId ? { addonId } : {}),
    ...(targetComponent ? { targetComponent } : {}),
    ...(compressionFlag ? { compression: compressionFlag } : {}),
    ...(unxzPath ? { unxzPath } : {}),
    syntheticSmoke,
    arm64_64k_page_verified,
  });

  console.log(
    JSON.stringify(
      {
        bundleId: built.bundleId,
        bundleKind: built.bundleKind,
        archivePath: built.archivePath,
        archiveSha256: built.archiveSha256,
        archiveSizeBytes: built.archiveSizeBytes,
        ...(built.selfExtractingFileName
          ? {
            selfExtractingFileName: built.selfExtractingFileName,
            selfExtractingPath: built.selfExtractingPath,
            selfExtractingSha256: built.selfExtractingSha256,
            selfExtractingSizeBytes: built.selfExtractingSizeBytes,
            selfExtractingMetadataPath: built.selfExtractingMetadataPath,
            unxzSha256: built.unxzSha256,
          }
          : {}),
        componentCount: built.manifest.components.length,
      },
      null,
      2,
    ),
  );
}
