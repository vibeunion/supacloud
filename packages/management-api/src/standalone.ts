import pkg from "../package.json";
import {
  invokeOpsdSync,
  POSTRUST_PROCESS_IDENTITY_PROBE_FLAG,
  POSTRUST_PROCESS_IDENTITY_TERMINATE_FLAG,
  runDataGatewayForeground,
} from "./services/rust-platformd";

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
  return args.length === 4 && args[0] === POSTRUST_PROCESS_IDENTITY_PROBE_FLAG;
}

export function isPostrustProcessIdentityTerminationCommand(args: string[]): boolean {
  return args.length === 5 && args[0] === POSTRUST_PROCESS_IDENTITY_TERMINATE_FLAG;
}

export function isStorageDataPlaneCommand(args: string[]): boolean {
  return args.length === 1 && args[0] === "--storage-data-plane";
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (isStandaloneVersionCommand(args)) {
    writeStandaloneIdentity(`SupaCloud Version: ${pkg.version}`);
  } else if (
    isSystemdUnitBrokerDigestCommand(args)
    || isPostrustLauncherDigestCommand(args)
    || isPostrustProcessIdentityProbeCommand(args)
    || isPostrustProcessIdentityTerminationCommand(args)
  ) {
    const res = invokeOpsdSync(args);
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    process.exitCode = res.exitCode;
  } else if (isStorageDataPlaneCommand(args)) {
    process.exitCode = runDataGatewayForeground();
  } else {
    const { startManagementApi } = await import("./index");
    startManagementApi();
  }
}
