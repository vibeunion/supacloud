import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify } from "node:crypto";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

const closed = { additionalProperties: false } as const;
const sha256Pattern = "^[a-f0-9]{64}$";
const semverPattern = "^(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)\\.(?:0|[1-9]\\d*)(?:[+-][A-Za-z0-9._-]+)?$";
const safeIdentifierPattern = "^[a-z0-9][a-z0-9._-]{0,63}$";
const safeRelativePathPattern = "^(?!/)(?!.*(?:^|/)\\.\\.(?:/|$))[A-Za-z0-9._/-]{1,256}$";

export const OFFLINE_BUNDLE_MANIFEST_SCHEMA = "supacloud.offline-bundle-manifest.v1";
export const OFFLINE_BUNDLE_MANIFEST_FILENAME = "SUPACLOUD-OFFLINE-BUNDLE.json";
export const OFFLINE_BUNDLE_SIGNATURE_FILENAME = "SUPACLOUD-OFFLINE-BUNDLE.sig";

/**
 * Default pinned Ed25519 public key (SPKI PEM) used for offline bundle signature
 * verification when SUPACLOUD_OFFLINE_TRUSTED_PUBLIC_KEY_PEM is not overridden.
 */
export const DEFAULT_OFFLINE_BUNDLE_PUBLIC_KEY_PEM = [
  "-----BEGIN PUBLIC KEY-----",
  "MCowBQYDK2VwAyEAi6uKQNYh2ZG3jXyxvidULnIOABnvhfd3iB7fWSek9i4=",
  "-----END PUBLIC KEY-----",
].join("\n");

export const SUPPORTED_OFFLINE_ARCHITECTURES = ["amd64", "arm64"] as const;
export type OfflineArchitecture = (typeof SUPPORTED_OFFLINE_ARCHITECTURES)[number];

export const SUPPORTED_LINUX_DISTRO_FAMILIES = [
  "debian",
  "ubuntu",
  "rhel",
  "openeuler",
  "anolis",
  "opencloudos",
] as const;
export type SupportedLinuxDistroFamily = (typeof SUPPORTED_LINUX_DISTRO_FAMILIES)[number];

export const CORE_OFFLINE_COMPONENTS = [
  "postgres",
  "postrust",
  "ferriskey",
  "gotrue",
  "realtime-gateway",
  "edge-gateway",
  "management-api",
  "edge-runtime",
  "image-gateway",
  "jit-gateway",
  "opsd",
  "data-gateway",
  "worker-supervisor",
  "victoria-logs",
  "web-console",
] as const;
export type CoreOfflineComponent = (typeof CORE_OFFLINE_COMPONENTS)[number];

export const OPTIONAL_OFFLINE_ADDONS = [
  "addon-doc-media",
  "addon-storage",
  "addon-pipelines-realtime-elixir",
  "addon-runtime-podman",
  "addon-pigsty-ha",
] as const;
export type OptionalOfflineAddon = (typeof OPTIONAL_OFFLINE_ADDONS)[number];

export const OfflineArchitectureSchema = Type.Union([
  Type.Literal("amd64"),
  Type.Literal("arm64"),
]);

export const OfflineBundleKindSchema = Type.Union([
  Type.Literal("core"),
  Type.Literal("addon"),
  Type.Literal("patch"),
]);
export type OfflineBundleKind = Static<typeof OfflineBundleKindSchema>;

export const OfflineDatabaseModeSchema = Type.Union([
  Type.Literal("bundled"),
  Type.Literal("external"),
]);
export type OfflineDatabaseMode = Static<typeof OfflineDatabaseModeSchema>;

export const OfflinePostgresSslModeSchema = Type.Union([
  Type.Literal("disable"),
  Type.Literal("prefer"),
  Type.Literal("require"),
  Type.Literal("verify-ca"),
  Type.Literal("verify-full"),
]);
export type OfflinePostgresSslMode = Static<typeof OfflinePostgresSslModeSchema>;

export const MIN_SUPPORTED_EXTERNAL_POSTGRES_MAJOR = 15;
export const REQUIRED_EXTERNAL_POSTGRES_EXTENSIONS = ["pgcrypto", "uuid-ossp"] as const;
export const RECOMMENDED_EXTERNAL_POSTGRES_EXTENSIONS = [
  "vector",
  "pg_stat_statements",
  "pgmq",
  "pg_graphql",
] as const;

export const OfflineUpgradeRiskClassSchema = Type.Union([
  Type.Literal("class-a"),
  Type.Literal("class-b"),
  Type.Literal("class-c"),
]);
export type OfflineUpgradeRiskClass = Static<typeof OfflineUpgradeRiskClassSchema>;

export const OfflineArtifactDeliveryKindSchema = Type.Union([
  Type.Literal("oci-image-archive"),
  Type.Literal("native-binary"),
  Type.Literal("static-web-archive"),
  Type.Literal("systemd-template"),
  Type.Literal("addon-archive"),
  Type.Literal("repo-archive"),
  Type.Literal("runtime-archive"),
]);
export type OfflineArtifactDeliveryKind = Static<typeof OfflineArtifactDeliveryKindSchema>;

export const OfflineComponentEntrySchema = Type.Object({
  id: Type.String({ pattern: safeIdentifierPattern }),
  version: Type.String({ pattern: semverPattern }),
  category: Type.Union([Type.Literal("core"), Type.Literal("addon")]),
  delivery_kind: OfflineArtifactDeliveryKindSchema,
  upgrade_class: OfflineUpgradeRiskClassSchema,
  relative_path: Type.String({ pattern: safeRelativePathPattern }),
  sha256: Type.String({ pattern: sha256Pattern }),
  size_bytes: Type.Integer({ minimum: 1 }),
  requires_db_backup: Type.Boolean(),
  supports_arm64_64k_page: Type.Boolean(),
  patch_stamp: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  health_endpoint: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  systemd_unit: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
}, closed);
export type OfflineComponentEntry = Static<typeof OfflineComponentEntrySchema>;

export const OfflineBundleManifestSchema = Type.Object({
  schema: Type.Literal(OFFLINE_BUNDLE_MANIFEST_SCHEMA),
  bundle_id: Type.String({ pattern: safeIdentifierPattern }),
  bundle_kind: OfflineBundleKindSchema,
  release_version: Type.String({ pattern: semverPattern }),
  architecture: OfflineArchitectureSchema,
  built_at: Type.String({ minLength: 20, maxLength: 40 }),
  source_commit: Type.String({ pattern: "^[a-f0-9]{40}$" }),
  min_glibc_version: Type.String({ pattern: "^\\d+\\.\\d+$" }),
  supported_distro_families: Type.Array(
    Type.Union([
      Type.Literal("debian"),
      Type.Literal("ubuntu"),
      Type.Literal("rhel"),
      Type.Literal("openeuler"),
      Type.Literal("anolis"),
      Type.Literal("opencloudos"),
    ]),
    { minItems: 1, maxItems: 6 },
  ),
  addon_id: Type.Optional(Type.String({ pattern: safeIdentifierPattern })),
  target_component: Type.Optional(Type.String({ pattern: safeIdentifierPattern })),
  min_compatible_release: Type.Optional(Type.String({ pattern: semverPattern })),
  total_unpacked_bytes: Type.Integer({ minimum: 1 }),
  components: Type.Array(OfflineComponentEntrySchema, { minItems: 1, maxItems: 32 }),
}, closed);
export type OfflineBundleManifest = Static<typeof OfflineBundleManifestSchema>;

export interface HostEnvironmentProbeInput {
  osReleaseText: string;
  unameMachine: string;
  pageSizeBytes: number;
  selinuxMode: "disabled" | "permissive" | "enforcing";
  podmanVersion?: string | null;
  dockerVersion?: string | null;
  hasBundledStaticPodman?: boolean;
  databaseMode?: OfflineDatabaseMode;
}

export interface LinuxDistroCompatibilityReport {
  supported: boolean;
  distroId: string;
  distroFamily: SupportedLinuxDistroFamily | "unsupported";
  versionId: string;
  prettyName: string;
  architecture: OfflineArchitecture | "unsupported";
  pageSizeBytes: number;
  requires64kPageCompatibleRuntime: boolean;
  selinuxMode: "disabled" | "permissive" | "enforcing";
  selinuxVolumeFlag: ":Z" | "";
  requiresRestorecon: boolean;
  containerRuntime: "podman" | "docker" | "bundled-static-podman" | "missing";
  quadletSupported: boolean;
  systemdUnitStrategy: "standard-service";
  hostRepoIsolation: "strict-zero-mutation";
  warnings: string[];
  blockers: string[];
}

export function classifyComponentUpgradeRisk(componentId: string, isMajorPgUpgrade = false): OfflineUpgradeRiskClass {
  if (componentId === "postgres" && isMajorPgUpgrade) {
    return "class-c";
  }
  const classBComponents = new Set([
    "postgres",
    "management-api",
    "opsd",
    "edge-runtime",
    "ferriskey",
    "gotrue",
    "realtime-elixir",
    "storage",
  ]);
  return classBComponents.has(componentId) ? "class-b" : "class-a";
}

function parseOsReleaseMap(osReleaseText: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of osReleaseText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    let value = line.slice(eqIndex + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function normalizeLinuxArchitecture(unameMachine: string): OfflineArchitecture | "unsupported" {
  const normalized = unameMachine.trim().toLowerCase();
  if (normalized === "x86_64" || normalized === "amd64") return "amd64";
  if (normalized === "aarch64" || normalized === "arm64") return "arm64";
  return "unsupported";
}

function parseMajorMinor(versionText: string | null | undefined): { major: number; minor: number } | null {
  if (!versionText) return null;
  const match = /(\d+)\.(\d+)/.exec(versionText);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor)) return null;
  return { major, minor };
}

function resolveDistroFamily(id: string, idLike: string): SupportedLinuxDistroFamily | "unsupported" {
  const normalizedId = id.toLowerCase();
  const likeTokens = idLike.toLowerCase().split(/\s+/).filter(Boolean);

  if (normalizedId === "openeuler" || likeTokens.includes("openeuler")) {
    return "openeuler";
  }
  if (normalizedId === "anolis" || likeTokens.includes("anolis")) {
    return "anolis";
  }
  if (
    normalizedId === "opencloudos" ||
    normalizedId === "tencentos" ||
    likeTokens.includes("opencloudos") ||
    likeTokens.includes("tencentos")
  ) {
    return "opencloudos";
  }
  if (normalizedId === "ubuntu") {
    return "ubuntu";
  }
  if (normalizedId === "debian" || likeTokens.includes("debian")) {
    return "debian";
  }
  if (
    ["rhel", "rocky", "almalinux", "centos", "ol"].includes(normalizedId) ||
    likeTokens.some((token) => ["rhel", "fedora", "centos"].includes(token))
  ) {
    return "rhel";
  }
  return "unsupported";
}

export function resolveLinuxDistroCompatibility(
  probe: HostEnvironmentProbeInput,
): LinuxDistroCompatibilityReport {
  const fields = parseOsReleaseMap(probe.osReleaseText);
  const distroId = (fields["ID"] ?? "unknown").toLowerCase();
  const idLike = fields["ID_LIKE"] ?? "";
  const versionId = fields["VERSION_ID"] ?? "unknown";
  const prettyName = fields["PRETTY_NAME"] ?? `${distroId} ${versionId}`.trim();
  const distroFamily = resolveDistroFamily(distroId, idLike);
  const architecture = normalizeLinuxArchitecture(probe.unameMachine);

  const warnings: string[] = [];
  const blockers: string[] = [];

  if (distroFamily === "unsupported") {
    blockers.push(
      `Unsupported Linux distribution '${distroId}'. Supported families: Debian, Ubuntu, RHEL/Rocky/AlmaLinux, openEuler, Anolis OS, OpenCloudOS.`,
    );
  }
  if (architecture === "unsupported") {
    blockers.push(`Unsupported CPU architecture '${probe.unameMachine}'. Only x86_64 (amd64) and aarch64 (arm64) are supported.`);
  }

  const majorVersion = Number.parseInt(versionId.split(".")[0] ?? "", 10);
  if (distroFamily === "debian" && Number.isFinite(majorVersion) && majorVersion < 11) {
    blockers.push(`Debian ${versionId} is below minimum supported baseline Debian 11.`);
  }
  if (distroFamily === "ubuntu" && Number.isFinite(majorVersion) && majorVersion < 20) {
    blockers.push(`Ubuntu ${versionId} is below minimum supported baseline Ubuntu 20.04.`);
  }
  if (distroFamily === "rhel" && Number.isFinite(majorVersion) && majorVersion < 8) {
    blockers.push(`RHEL-family ${versionId} is below minimum supported baseline EL8 (glibc 2.28).`);
  }
  if (distroFamily === "openeuler" && Number.isFinite(majorVersion) && majorVersion < 22) {
    blockers.push(`openEuler ${versionId} is below minimum supported baseline openEuler 22.03 LTS.`);
  }
  if (distroFamily === "anolis" && Number.isFinite(majorVersion) && majorVersion < 8) {
    blockers.push(`Anolis OS ${versionId} is below minimum supported baseline Anolis OS 8.`);
  }
  if (distroFamily === "opencloudos" && Number.isFinite(majorVersion) && majorVersion < 8) {
    blockers.push(`OpenCloudOS ${versionId} is below minimum supported baseline OpenCloudOS 8.`);
  }

  const requires64kPageCompatibleRuntime = architecture === "arm64" && probe.pageSizeBytes === 65536;
  if (requires64kPageCompatibleRuntime) {
    warnings.push(
      "Detected ARM64 64KB kernel page size (Kunpeng/Phytium). Offline installer enforces 64KB-aligned runtime binaries.",
    );
  } else if (probe.pageSizeBytes !== 4096 && probe.pageSizeBytes !== 16384 && probe.pageSizeBytes !== 65536) {
    blockers.push(`Unsupported kernel memory page size: ${probe.pageSizeBytes} bytes.`);
  }

  const podmanVer = parseMajorMinor(probe.podmanVersion);
  const dockerVer = parseMajorMinor(probe.dockerVersion);
  const quadletSupported = Boolean(
    podmanVer && (podmanVer.major > 4 || (podmanVer.major === 4 && podmanVer.minor >= 4)),
  );

  let containerRuntime: LinuxDistroCompatibilityReport["containerRuntime"] = "missing";
  if (podmanVer) {
    containerRuntime = "podman";
    if (!quadletSupported) {
      warnings.push(
        `Host Podman ${probe.podmanVersion} is older than 4.4 (no Quadlet generator); using portable pre-rendered systemd .service units.`,
      );
    }
  } else if (dockerVer) {
    containerRuntime = "docker";
    warnings.push(
      `Podman not detected; adopting pre-installed Docker Engine ${probe.dockerVersion} via portable systemd .service units.`,
    );
  } else if (probe.hasBundledStaticPodman) {
    containerRuntime = "bundled-static-podman";
    warnings.push(
      "No host container runtime detected; offline installer will provision addon-runtime-podman static binaries.",
    );
  } else if (probe.databaseMode === "external") {
    warnings.push(
      "No Podman/Docker detected on host, which is allowed in external database mode (local supacloud-postgres.service is skipped; optional containerized add-ons still require Podman/Docker).",
    );
  } else {
    blockers.push(
      "Neither Podman nor Docker is installed on the host, and addon-runtime-podman is not present in addons/.",
    );
  }

  if (distroFamily === "openeuler" || distroFamily === "anolis" || distroFamily === "opencloudos") {
    warnings.push(
      `Domestic OS compatibility active (${prettyName}): host package repositories and system OpenSSL/OpenSSH remain strictly untouched.`,
    );
  }

  const selinuxActive = probe.selinuxMode === "enforcing" || probe.selinuxMode === "permissive";
  if (probe.selinuxMode === "enforcing") {
    warnings.push(
      "SELinux is Enforcing: keeping SELinux enabled and applying :Z container labels plus restorecon on /opt/supacloud.",
    );
  }

  return {
    supported: blockers.length === 0,
    distroId,
    distroFamily,
    versionId,
    prettyName,
    architecture,
    pageSizeBytes: probe.pageSizeBytes,
    requires64kPageCompatibleRuntime,
    selinuxMode: probe.selinuxMode,
    selinuxVolumeFlag: selinuxActive ? ":Z" : "",
    requiresRestorecon: selinuxActive,
    containerRuntime,
    quadletSupported,
    systemdUnitStrategy: "standard-service",
    hostRepoIsolation: "strict-zero-mutation",
    warnings,
    blockers,
  };
}

function canonicalizeJsonValue(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeJsonValue).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  const entries = keys
    .filter((key) => record[key] !== undefined)
    .map((key) => `${JSON.stringify(key)}:${canonicalizeJsonValue(record[key])}`);
  return `{${entries.join(",")}}`;
}

export function parseOfflineBundleManifest(input: unknown): OfflineBundleManifest {
  const parsed: unknown = typeof input === "string" ? JSON.parse(input) : input;
  if (!Value.Check(OfflineBundleManifestSchema, parsed)) {
    const firstIssue = [...Value.Errors(OfflineBundleManifestSchema, parsed)][0];
    throw new Error(
      `Invalid offline bundle manifest${firstIssue ? ` at ${firstIssue.instancePath || "/"}: ${firstIssue.message}` : ""}`,
    );
  }
  if (!Number.isFinite(Date.parse(parsed.built_at))) {
    throw new Error("Offline bundle manifest built_at must be a valid ISO-8601 timestamp");
  }
  const ids = new Set<string>();
  let declaredComponentBytes = 0;
  for (const component of parsed.components) {
    if (ids.has(component.id)) {
      throw new Error(`Duplicate component '${component.id}' in offline bundle manifest`);
    }
    ids.add(component.id);
    declaredComponentBytes += component.size_bytes;
    if (component.upgrade_class === "class-b" && !component.requires_db_backup) {
      throw new Error(`Class-B component '${component.id}' must declare requires_db_backup=true`);
    }
  }
  if (declaredComponentBytes !== parsed.total_unpacked_bytes) {
    throw new Error("Offline bundle manifest total_unpacked_bytes must equal the sum of component sizes");
  }
  if (parsed.bundle_kind === "core") {
    for (const requiredCore of CORE_OFFLINE_COMPONENTS) {
      if (!ids.has(requiredCore)) {
        throw new Error(`Core offline bundle manifest is missing required component '${requiredCore}'`);
      }
    }
  }
  if (parsed.bundle_kind === "addon" && !parsed.addon_id) {
    throw new Error("Addon offline bundle manifest must specify addon_id");
  }
  if (parsed.bundle_kind === "patch") {
    if (!parsed.target_component || parsed.components.length !== 1 || parsed.components[0]?.id !== parsed.target_component) {
      throw new Error("Patch offline bundle manifest must contain exactly one matching target_component");
    }
  }
  return structuredClone(parsed);
}

export function canonicalizeOfflineBundleManifest(manifest: OfflineBundleManifest): string {
  const validated = parseOfflineBundleManifest(manifest);
  return canonicalizeJsonValue(validated);
}

export function offlineBundleManifestDigest(manifest: OfflineBundleManifest): string {
  return createHash("sha256")
    .update(canonicalizeOfflineBundleManifest(manifest), "utf8")
    .digest("hex");
}

export function generateOfflineBundleSigningKeyPair(): {
  publicKeyPem: string;
  privateKeyPem: string;
} {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return {
    publicKeyPem: publicKey.export({ format: "pem", type: "spki" }).toString(),
    privateKeyPem: privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
  };
}

export function signOfflineBundleManifest(
  manifest: OfflineBundleManifest,
  privateKeyPem: string,
): string {
  const payload = Buffer.from(canonicalizeOfflineBundleManifest(manifest), "utf8");
  const key = createPrivateKey(privateKeyPem);
  return sign(null, payload, key).toString("base64");
}

export function verifyOfflineBundleManifestSignature(
  manifest: OfflineBundleManifest,
  signatureBase64: string,
  publicKeyPem: string = DEFAULT_OFFLINE_BUNDLE_PUBLIC_KEY_PEM,
): boolean {
  const trimmedSig = signatureBase64.trim();
  if (!trimmedSig || !/^[A-Za-z0-9+/=]+$/.test(trimmedSig)) return false;
  try {
    const payload = Buffer.from(canonicalizeOfflineBundleManifest(manifest), "utf8");
    const signature = Buffer.from(trimmedSig, "base64");
    if (signature.length !== 64) return false;
    const key = createPublicKey(publicKeyPem);
    return verify(null, payload, key, signature);
  } catch {
    return false;
  }
}

export interface OfflineUpgradeComponentDiff {
  id: string;
  previousVersion: string | null;
  targetVersion: string;
  changeType: "install" | "upgrade" | "unchanged" | "patch";
  upgradeClass: OfflineUpgradeRiskClass;
  requiresDbBackup: boolean;
}

export interface OfflineUpgradePreflightInput {
  manifest: OfflineBundleManifest;
  signatureBase64: string;
  trustedPublicKeyPem?: string;
  hostCompatibility: LinuxDistroCompatibilityReport;
  availableDiskBytes: number;
  installedComponentVersions: Readonly<Record<string, string | undefined>>;
  artifactDigestsVerified: boolean;
}

export interface OfflineUpgradePreflightReport {
  ready: boolean;
  signatureVerified: boolean;
  artifactDigestsVerified: boolean;
  manifestSha256: string;
  bundleId: string;
  bundleKind: OfflineBundleKind;
  targetReleaseVersion: string;
  highestRiskClass: OfflineUpgradeRiskClass;
  requiresPreUpgradeBackup: boolean;
  requiredDiskBytes: number;
  availableDiskBytes: number;
  componentDiffs: OfflineUpgradeComponentDiff[];
  warnings: string[];
  blockers: string[];
}

const RISK_ORDER: Readonly<Record<OfflineUpgradeRiskClass, number>> = {
  "class-a": 1,
  "class-b": 2,
  "class-c": 3,
};

export function evaluateOfflineUpgradePreflight(
  input: OfflineUpgradePreflightInput,
): OfflineUpgradePreflightReport {
  const manifest = parseOfflineBundleManifest(input.manifest);
  const manifestSha256 = offlineBundleManifestDigest(manifest);
  const signatureVerified = verifyOfflineBundleManifestSignature(
    manifest,
    input.signatureBase64,
    input.trustedPublicKeyPem ?? DEFAULT_OFFLINE_BUNDLE_PUBLIC_KEY_PEM,
  );

  const blockers = [...input.hostCompatibility.blockers];
  const warnings = [...input.hostCompatibility.warnings];

  if (!signatureVerified) {
    blockers.push("Ed25519 cryptographic signature verification failed for SUPACLOUD-OFFLINE-BUNDLE.sig.");
  }
  if (!input.artifactDigestsVerified) {
    blockers.push("One or more offline bundle member files failed SHA-256 integrity verification.");
  }
  if (input.hostCompatibility.architecture !== manifest.architecture) {
    blockers.push(
      `Bundle architecture '${manifest.architecture}' does not match host architecture '${input.hostCompatibility.architecture}'.`,
    );
  }
  if (
    input.hostCompatibility.distroFamily !== "unsupported" &&
    !manifest.supported_distro_families.includes(input.hostCompatibility.distroFamily)
  ) {
    blockers.push(
      `Bundle does not declare support for Linux distro family '${input.hostCompatibility.distroFamily}'.`,
    );
  }

  if (input.hostCompatibility.requires64kPageCompatibleRuntime) {
    const incompatible64k = manifest.components.filter((component) => !component.supports_arm64_64k_page);
    if (incompatible64k.length > 0) {
      blockers.push(
        `Components incompatible with ARM64 64KB kernel page size: ${incompatible64k.map((c) => c.id).join(", ")}.`,
      );
    }
  }

  const requiredDiskBytes = Math.ceil(manifest.total_unpacked_bytes * 2.5);
  if (input.availableDiskBytes < requiredDiskBytes) {
    blockers.push(
      `Insufficient disk space: ${(input.availableDiskBytes / 1024 / 1024 / 1024).toFixed(2)} GiB free, at least ${(requiredDiskBytes / 1024 / 1024 / 1024).toFixed(2)} GiB required (2.5x unpacked bundle).`,
    );
  }

  let highestRiskClass: OfflineUpgradeRiskClass = "class-a";
  let requiresPreUpgradeBackup = false;
  const componentDiffs: OfflineUpgradeComponentDiff[] = [];

  for (const component of manifest.components) {
    const previousVersion = input.installedComponentVersions[component.id] ?? null;
    const changeType: OfflineUpgradeComponentDiff["changeType"] =
      previousVersion === null
        ? "install"
        : previousVersion === component.version
          ? manifest.bundle_kind === "patch"
            ? "patch"
            : "unchanged"
          : manifest.bundle_kind === "patch"
            ? "patch"
            : "upgrade";

    if (changeType !== "unchanged") {
      if (RISK_ORDER[component.upgrade_class] > RISK_ORDER[highestRiskClass]) {
        highestRiskClass = component.upgrade_class;
      }
      if (component.requires_db_backup) {
        requiresPreUpgradeBackup = true;
      }
    }

    if (component.upgrade_class === "class-c" && previousVersion !== null && previousVersion !== component.version) {
      blockers.push(
        `Component '${component.id}' (${previousVersion} -> ${component.version}) is a Class-C major database upgrade and must run through the dedicated pg_upgrade evidence workflow instead of in-place replacement.`,
      );
    }

    componentDiffs.push({
      id: component.id,
      previousVersion,
      targetVersion: component.version,
      changeType,
      upgradeClass: component.upgrade_class,
      requiresDbBackup: component.requires_db_backup,
    });
  }

  if (requiresPreUpgradeBackup) {
    warnings.push(
      "Class-B forward schema migration components detected: transaction will automatically create a verified pg_dump snapshot before cutover.",
    );
  }

  return {
    ready: blockers.length === 0,
    signatureVerified,
    artifactDigestsVerified: input.artifactDigestsVerified,
    manifestSha256,
    bundleId: manifest.bundle_id,
    bundleKind: manifest.bundle_kind,
    targetReleaseVersion: manifest.release_version,
    highestRiskClass,
    requiresPreUpgradeBackup,
    requiredDiskBytes,
    availableDiskBytes: input.availableDiskBytes,
    componentDiffs,
    warnings,
    blockers,
  };
}

export interface PortableContainerUnitSpec {
  unitName: string;
  description: string;
  runtimeExecutable: "/usr/bin/podman" | "/usr/bin/docker" | "/opt/supacloud/current/bin/podman";
  containerName: string;
  imageRef: string;
  networkName: string;
  envFiles: string[];
  volumes: Array<{ hostPath: string; containerPath: string; readOnly?: boolean }>;
  publishedPorts?: Array<{ hostIp?: string; hostPort: number; containerPort: number }>;
  selinuxVolumeFlag: ":Z" | "";
  afterUnits?: string[];
  extraArgs?: string[];
}

export function renderPortableContainerSystemdUnit(spec: PortableContainerUnitSpec): string {
  if (!/^[a-z0-9][a-z0-9._@-]*\.service$/.test(spec.unitName)) {
    throw new Error(`Invalid systemd unit name: ${spec.unitName}`);
  }
  if (!/^[a-z0-9][a-z0-9_.-]*$/.test(spec.containerName)) {
    throw new Error(`Invalid container name: ${spec.containerName}`);
  }
  const isPodman = spec.runtimeExecutable.endsWith("/podman");
  const afterList = ["network-online.target", ...(spec.afterUnits ?? [])].join(" ");
  const wantsList = ["network-online.target", ...(spec.afterUnits ?? [])].join(" ");

  const runFlags: string[] = [
    spec.runtimeExecutable,
    "run",
    "--rm",
    ...(isPodman ? ["--replace", "--sdnotify=conmon"] : []),
    "--name",
    spec.containerName,
    "--network",
    spec.networkName,
  ];

  for (const envFile of spec.envFiles) {
    runFlags.push("--env-file", envFile);
  }
  for (const port of spec.publishedPorts ?? []) {
    const bindPrefix = port.hostIp ? `${port.hostIp}:` : "";
    runFlags.push("-p", `${bindPrefix}${port.hostPort}:${port.containerPort}`);
  }
  for (const vol of spec.volumes) {
    const options: string[] = [];
    if (vol.readOnly) options.push("ro");
    if (spec.selinuxVolumeFlag === ":Z") options.push("Z");
    const suffix = options.length > 0 ? `:${options.join(",")}` : "";
    runFlags.push("-v", `${vol.hostPath}:${vol.containerPath}${suffix}`);
  }
  for (const extra of spec.extraArgs ?? []) {
    runFlags.push(extra);
  }
  runFlags.push(spec.imageRef);

  return [
    "[Unit]",
    `Description=${spec.description}`,
    `After=${afterList}`,
    `Wants=${wantsList}`,
    "PartOf=supacloud.target",
    "",
    "[Service]",
    `Type=${isPodman ? "notify" : "simple"}`,
    ...(isPodman ? ["NotifyAccess=all"] : []),
    "Restart=always",
    "RestartSec=5s",
    "TimeoutStopSec=30s",
    `ExecStartPre=-${spec.runtimeExecutable} rm -f ${spec.containerName}`,
    `ExecStart=${runFlags.join(" ")}`,
    `ExecStop=-${spec.runtimeExecutable} stop -t 15 ${spec.containerName}`,
    "",
    "[Install]",
    "WantedBy=supacloud.target multi-user.target",
    "",
  ].join("\n");
}

export interface PortableBinaryUnitSpec {
  unitName: string;
  description: string;
  executablePath: string;
  args?: string[];
  user?: string;
  group?: string;
  workingDirectory?: string;
  envFile?: string;
  afterUnits?: string[];
}

export function renderPortableBinarySystemdUnit(spec: PortableBinaryUnitSpec): string {
  if (!/^[a-z0-9][a-z0-9._@-]*\.service$/.test(spec.unitName)) {
    throw new Error(`Invalid systemd unit name: ${spec.unitName}`);
  }
  const afterList = ["network-online.target", ...(spec.afterUnits ?? [])].join(" ");
  const execLine = [spec.executablePath, ...(spec.args ?? [])].join(" ");
  return [
    "[Unit]",
    `Description=${spec.description}`,
    `After=${afterList}`,
    `Wants=${afterList}`,
    "PartOf=supacloud.target",
    "",
    "[Service]",
    "Type=simple",
    `User=${spec.user ?? "root"}`,
    `Group=${spec.group ?? "root"}`,
    ...(spec.workingDirectory ? [`WorkingDirectory=${spec.workingDirectory}`] : []),
    ...(spec.envFile ? [`EnvironmentFile=-${spec.envFile}`] : []),
    `ExecStart=${execLine}`,
    "Restart=always",
    "RestartSec=5s",
    "LimitNOFILE=65536",
    "",
    "[Install]",
    "WantedBy=supacloud.target multi-user.target",
    "",
  ].join("\n");
}

export function resolveSystemdAfterUnitsForDatabaseMode(
  databaseMode: OfflineDatabaseMode,
): string[] {
  return databaseMode === "external" ? [] : ["supacloud-postgres.service"];
}

export interface ExternalPostgresConnectionInput {
  databaseUrl?: string;
  host?: string;
  port?: number | string;
  database?: string;
  username?: string;
  password?: string;
  sslMode?: OfflinePostgresSslMode | string;
}

export interface NormalizedExternalPostgresConfig {
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  sslMode: OfflinePostgresSslMode;
  databaseUrl: string;
  redactedDatabaseUrl: string;
}

const VALID_SSL_MODES = new Set<OfflinePostgresSslMode>([
  "disable",
  "prefer",
  "require",
  "verify-ca",
  "verify-full",
]);

function assertSingleLineNoControlChars(value: string, fieldName: string): void {
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`${fieldName} must not contain newline or NUL characters`);
  }
}

function normalizeSslMode(raw: string | undefined | null): OfflinePostgresSslMode {
  const candidate = (raw ?? "prefer").trim().toLowerCase() as OfflinePostgresSslMode;
  if (!VALID_SSL_MODES.has(candidate)) {
    throw new Error(
      `Invalid PostgreSQL sslmode '${raw ?? ""}'. Supported values: disable, prefer, require, verify-ca, verify-full`,
    );
  }
  return candidate;
}

function formatHostForUrl(host: string): string {
  if (host.includes(":") && !host.startsWith("[") && !host.endsWith("]")) {
    return `[${host}]`;
  }
  return host;
}

export function normalizeExternalPostgresConnection(
  input: ExternalPostgresConnectionInput,
): NormalizedExternalPostgresConfig {
  const rawUrl = input.databaseUrl?.trim() ?? "";
  if (rawUrl.length > 0) {
    assertSingleLineNoControlChars(rawUrl, "databaseUrl");
    if (!/^postgres(?:ql)?:\/\/\S+$/.test(rawUrl)) {
      throw new Error("databaseUrl must be a single-line postgres:// or postgresql:// URI without spaces");
    }
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error("databaseUrl is not a valid PostgreSQL connection URI");
    }
    if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
      throw new Error("databaseUrl must use postgres:// or postgresql://");
    }
    const host = parsed.hostname.trim();
    if (!host) {
      throw new Error("databaseUrl must include a PostgreSQL hostname or IP address");
    }
    const portNum = parsed.port ? Number.parseInt(parsed.port, 10) : 5432;
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error(`Invalid PostgreSQL port '${parsed.port}' in databaseUrl`);
    }
    const database = decodeURIComponent(parsed.pathname.replace(/^\/+/, "")).trim();
    if (!database || database.includes("/")) {
      throw new Error("databaseUrl must specify a database name (e.g. /postgres)");
    }
    const username = decodeURIComponent(parsed.username).trim();
    if (!username) {
      throw new Error("databaseUrl must specify a PostgreSQL username");
    }
    const password = decodeURIComponent(parsed.password);
    const sslMode = normalizeSslMode(
      parsed.searchParams.get("sslmode") ?? input.sslMode ?? "prefer",
    );

    assertSingleLineNoControlChars(host, "host");
    assertSingleLineNoControlChars(database, "database");
    assertSingleLineNoControlChars(username, "username");
    assertSingleLineNoControlChars(password, "password");

    const searchParams = new URLSearchParams(parsed.searchParams);
    searchParams.set("sslmode", sslMode);
    const query = searchParams.toString();
    const hostFormatted = formatHostForUrl(host);
    const authSegment =
      password.length > 0
        ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}`
        : encodeURIComponent(username);
    const redactedAuthSegment =
      password.length > 0 ? `${encodeURIComponent(username)}:***` : encodeURIComponent(username);
    const pathAndQuery = `/${encodeURIComponent(database)}${query ? `?${query}` : ""}`;

    return {
      host,
      port: portNum,
      database,
      username,
      password,
      sslMode,
      databaseUrl: `postgresql://${authSegment}@${hostFormatted}:${portNum}${pathAndQuery}`,
      redactedDatabaseUrl: `postgresql://${redactedAuthSegment}@${hostFormatted}:${portNum}${pathAndQuery}`,
    };
  }

  const host = (input.host ?? "").trim();
  if (!host || /\s/.test(host) || /[/?#@]/.test(host)) {
    throw new Error("External PostgreSQL host is required and must be a valid hostname or IP address");
  }
  assertSingleLineNoControlChars(host, "host");

  const rawPort = input.port === undefined || input.port === "" ? 5432 : Number(input.port);
  if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    throw new Error(`Invalid external PostgreSQL port '${String(input.port)}' (expected 1..65535)`);
  }

  const database = (input.database ?? "postgres").trim();
  if (!database || database.includes("/") || /\s/.test(database)) {
    throw new Error("External PostgreSQL database name is required and cannot contain spaces or '/'");
  }
  assertSingleLineNoControlChars(database, "database");

  const username = (input.username ?? "").trim();
  if (!username || /\s/.test(username)) {
    throw new Error("External PostgreSQL username is required");
  }
  assertSingleLineNoControlChars(username, "username");

  const password = input.password ?? "";
  assertSingleLineNoControlChars(password, "password");

  const sslMode = normalizeSslMode(input.sslMode);
  const hostFormatted = formatHostForUrl(host);
  const authSegment =
    password.length > 0
      ? `${encodeURIComponent(username)}:${encodeURIComponent(password)}`
      : encodeURIComponent(username);
  const redactedAuthSegment =
    password.length > 0 ? `${encodeURIComponent(username)}:***` : encodeURIComponent(username);
  const suffix = `/${encodeURIComponent(database)}?sslmode=${encodeURIComponent(sslMode)}`;

  return {
    host,
    port: rawPort,
    database,
    username,
    password,
    sslMode,
    databaseUrl: `postgresql://${authSegment}@${hostFormatted}:${rawPort}${suffix}`,
    redactedDatabaseUrl: `postgresql://${redactedAuthSegment}@${hostFormatted}:${rawPort}${suffix}`,
  };
}

export function redactPostgresUrl(databaseUrl: string): string {
  try {
    return normalizeExternalPostgresConnection({ databaseUrl }).redactedDatabaseUrl;
  } catch {
    return databaseUrl.replace(/(:\/\/[^:/?#\s]+:)([^@\s]+)(@)/, "$1***$3");
  }
}

export interface ExternalPostgresPreflightProbeInput {
  reachable: boolean;
  errorMessage?: string;
  serverVersionNum?: number;
  serverVersionText?: string;
  isSuperuser?: boolean;
  canCreateDb?: boolean;
  canCreateRole?: boolean;
  availableExtensions?: readonly string[];
}

export interface ExternalPostgresPreflightReport {
  ready: boolean;
  reachable: boolean;
  majorVersion: number | null;
  serverVersionText: string | null;
  multiTenantProvisioningReady: boolean;
  missingRequiredExtensions: string[];
  missingRecommendedExtensions: string[];
  warnings: string[];
  blockers: string[];
}

export function evaluateExternalPostgresPreflight(
  probe: ExternalPostgresPreflightProbeInput,
): ExternalPostgresPreflightReport {
  const warnings: string[] = [];
  const blockers: string[] = [];

  if (!probe.reachable) {
    blockers.push(
      `Cannot connect to external PostgreSQL database${probe.errorMessage ? `: ${probe.errorMessage}` : "."}`,
    );
    return {
      ready: false,
      reachable: false,
      majorVersion: null,
      serverVersionText: null,
      multiTenantProvisioningReady: false,
      missingRequiredExtensions: [...REQUIRED_EXTERNAL_POSTGRES_EXTENSIONS],
      missingRecommendedExtensions: [...RECOMMENDED_EXTERNAL_POSTGRES_EXTENSIONS],
      warnings,
      blockers,
    };
  }

  const versionNum = probe.serverVersionNum ?? 0;
  const majorVersion = versionNum >= 10000 ? Math.floor(versionNum / 10000) : null;
  const serverVersionText = probe.serverVersionText ?? (majorVersion ? `${majorVersion}.x` : null);

  if (majorVersion === null || majorVersion < MIN_SUPPORTED_EXTERNAL_POSTGRES_MAJOR) {
    blockers.push(
      `External PostgreSQL version (${serverVersionText ?? "unknown"}) is below minimum supported PostgreSQL ${MIN_SUPPORTED_EXTERNAL_POSTGRES_MAJOR}.`,
    );
  }

  const isSuperuser = Boolean(probe.isSuperuser);
  const canCreateDb = Boolean(probe.canCreateDb);
  const canCreateRole = Boolean(probe.canCreateRole);
  const multiTenantProvisioningReady = isSuperuser || (canCreateDb && canCreateRole);

  if (!multiTenantProvisioningReady) {
    warnings.push(
      "Connected role lacks SUPERUSER or CREATEDB + CREATEROLE privileges: control-plane metadata can initialize on the target database, but dynamic multi-tenant project creation (supa_<ref> / role_<ref>) requires DBA grant (`ALTER ROLE <user> CREATEDB CREATEROLE;`).",
    );
  }

  const extSet = new Set((probe.availableExtensions ?? []).map((ext) => ext.toLowerCase()));
  const missingRequiredExtensions = REQUIRED_EXTERNAL_POSTGRES_EXTENSIONS.filter(
    (ext) => !extSet.has(ext),
  );
  if (missingRequiredExtensions.length > 0) {
    blockers.push(
      `External PostgreSQL is missing required extensions in pg_available_extensions: ${missingRequiredExtensions.join(", ")}.`,
    );
  }

  const missingRecommendedExtensions = RECOMMENDED_EXTERNAL_POSTGRES_EXTENSIONS.filter(
    (ext) => !extSet.has(ext),
  );
  if (missingRecommendedExtensions.length > 0) {
    warnings.push(
      `Optional extensions not detected on external PostgreSQL (${missingRecommendedExtensions.join(", ")}); AI vector search, queues, or GraphQL features will remain disabled until installed by DBA.`,
    );
  }

  return {
    ready: blockers.length === 0,
    reachable: true,
    majorVersion,
    serverVersionText,
    multiTenantProvisioningReady,
    missingRequiredExtensions,
    missingRecommendedExtensions,
    warnings,
    blockers,
  };
}
