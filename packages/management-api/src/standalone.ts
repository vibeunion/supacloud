import pkg from "../package.json";

function writeStandaloneIdentity(identity: string): void {
  process.stdout.write(`${identity}\n`);
}

export function isStandaloneVersionCommand(args: string[]): boolean {
  return args.length === 1 && (args[0] === "--version" || args[0] === "-v");
}

export function isSystemdUnitBrokerDigestCommand(args: string[]): boolean {
  return args.length === 1 && args[0] === "--systemd-unit-helper-sha256";
}

export function isPostrustLauncherDigestCommand(args: string[]): boolean {
  return args.length === 1 && args[0] === "--postrust-launcher-sha256";
}

export function isPostrustProcessIdentityProbeCommand(args: string[]): boolean {
  return args.length === 4 && args[0] === "--postrust-process-identity-probe-v1";
}

export function isPostrustProcessIdentityTerminationCommand(args: string[]): boolean {
  return args.length === 5 && args[0] === "--postrust-process-identity-terminate-v1";
}

export function isStorageDataPlaneCommand(args: string[]): boolean {
  return args.length === 1 && args[0] === "--storage-data-plane";
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (isStandaloneVersionCommand(args)) {
    writeStandaloneIdentity(`SupaCloud Version: ${pkg.version}`);
  } else if (isSystemdUnitBrokerDigestCommand(args)) {
    const { EMBEDDED_SYSTEMD_UNIT_BROKER_SHA256 } = await import("./embedded-systemd-unit-broker");
    writeStandaloneIdentity(`SupaCloud systemd-unit helper SHA-256: ${EMBEDDED_SYSTEMD_UNIT_BROKER_SHA256}`);
  } else if (isPostrustLauncherDigestCommand(args)) {
    const { EMBEDDED_POSTRUST_LAUNCHER_SHA256 } = await import("./embedded-postrust-launcher");
    writeStandaloneIdentity(`SupaCloud Postrust launcher SHA-256: ${EMBEDDED_POSTRUST_LAUNCHER_SHA256}`);
  } else if (isPostrustProcessIdentityProbeCommand(args)) {
    const { runPostrustProcessIdentityProbe } = await import("./services/postrust-process-identity");
    process.exitCode = await runPostrustProcessIdentityProbe(args.slice(1));
  } else if (isPostrustProcessIdentityTerminationCommand(args)) {
    const { runPostrustProcessIdentityTermination } = await import("./services/postrust-process-identity");
    process.exitCode = await runPostrustProcessIdentityTermination(args.slice(1));
  } else if (isStorageDataPlaneCommand(args)) {
    const { startStorageDataPlane } = await import("./storage-data-plane");
    startStorageDataPlane();
  } else {
    const { startManagementApi } = await import("./index");
    startManagementApi();
  }
}
