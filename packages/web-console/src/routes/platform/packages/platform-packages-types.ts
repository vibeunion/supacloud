export type RiskClass = "class-a" | "class-b" | "class-c";

export interface LinuxDistroCompatibilityReport {
  supported: boolean;
  distroId: string;
  distroFamily: string;
  versionId: string;
  prettyName: string;
  architecture: string;
  pageSizeBytes: number;
  requires64kPageCompatibleRuntime: boolean;
  selinuxMode: string;
  containerRuntime: string;
  systemdUnitStrategy: string;
  hostRepoIsolation: string;
  warnings: string[];
  blockers: string[];
}

export interface InstalledComponentSnapshot {
  id: string;
  category: "core" | "addon";
  version: string | null;
  installed: boolean;
  enabled: boolean;
  status: "healthy" | "stopped" | "not_installed";
  upgradeClass: RiskClass;
  patchStamp: string | null;
  binaryOrUnit: string;
}

export interface StagedBundleItem {
  bundleId: string;
  fileName: string;
  archiveSha256: string;
  archiveBytes: number;
  stagedAt: string;
  signatureVerified: boolean;
  artifactDigestsVerified: boolean;
  manifestSha256: string;
  manifest: {
    bundle_kind: "core" | "addon" | "patch";
    release_version: string;
    architecture: string;
    components: Array<{ id: string; version: string; upgrade_class: RiskClass }>;
  };
}

export interface RetainedReleaseSummary {
  releaseId: string;
  version: string;
  installedAt: string;
  active: boolean;
  path: string;
}

export interface OfflineTransactionStepEvent {
  timestamp: string;
  stage: string;
  status: "running" | "succeeded" | "failed" | "rolled_back";
  message: string;
}

export interface OfflineTransactionStatus {
  transactionId: string;
  action: "apply_bundle" | "rollback_release";
  targetVersion: string;
  bundleId: string | null;
  riskClass: RiskClass;
  lifecycle: "running" | "succeeded" | "failed" | "rolled_back";
  backupDirectory: string | null;
  startedAt: string;
  updatedAt: string;
  events: OfflineTransactionStepEvent[];
}

export interface OfflinePlatformOverview {
  currentVersion: string;
  activeReleaseId: string | null;
  hostAgentMode: string;
  hostCompatibility: LinuxDistroCompatibilityReport;
  diskAvailableBytes: number;
  coreComponents: InstalledComponentSnapshot[];
  optionalAddons: InstalledComponentSnapshot[];
  stagedBundles: StagedBundleItem[];
  retainedReleases: RetainedReleaseSummary[];
  recentTransactions: OfflineTransactionStatus[];
}

export interface OfflineUpgradeComponentDiff {
  id: string;
  previousVersion: string | null;
  targetVersion: string;
  changeType: "install" | "upgrade" | "unchanged" | "patch";
  upgradeClass: RiskClass;
  requiresDbBackup: boolean;
}

export interface OfflineUpgradePreflightReport {
  ready: boolean;
  signatureVerified: boolean;
  artifactDigestsVerified: boolean;
  manifestSha256: string;
  bundleId: string;
  bundleKind: string;
  targetReleaseVersion: string;
  highestRiskClass: RiskClass;
  requiresPreUpgradeBackup: boolean;
  requiredDiskBytes: number;
  availableDiskBytes: number;
  componentDiffs: OfflineUpgradeComponentDiff[];
  warnings: string[];
  blockers: string[];
}

export function formatPackageBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const gib = bytes / 1024 / 1024 / 1024;
  if (gib >= 1) return `${gib.toFixed(2)} GiB`;
  const mib = bytes / 1024 / 1024;
  if (mib >= 1) return `${mib.toFixed(1)} MiB`;
  return `${Math.round(bytes / 1024)} KiB`;
}

export async function sha256HexFromBuffer(buffer: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
