import packageMetadata from "./package.json";
import {
  executeBundleFunction,
  parseBundleFunctionArgs,
  type BundleFunctionCliOptions,
} from "./bundle-function";
import { startEdgeRuntimeServer } from "./server";

export type EdgeRuntimeCliCommand =
  | { kind: "serve" }
  | { kind: "version"; output: string }
  | { kind: "bundle-function"; options: BundleFunctionCliOptions }
  | { kind: "error"; message: string };

export function edgeRuntimeVersionOutput(): string {
  return `supacloud-edge-runtime ${packageMetadata.version}`;
}

export function parseEdgeRuntimeCli(args: readonly string[]): EdgeRuntimeCliCommand {
  if (args.length === 0) return { kind: "serve" };
  if (args.length === 1 && args[0] === "--version") {
    return { kind: "version", output: edgeRuntimeVersionOutput() };
  }
  if (args[0] === "bundle-function") {
    const parsed = parseBundleFunctionArgs(args.slice(1));
    if (!parsed.ok) {
      return { kind: "error", message: parsed.message };
    }
    return { kind: "bundle-function", options: parsed.options };
  }
  return {
    kind: "error",
    message: `Unknown argument: ${args.join(" ")}`,
  };
}

export async function runEdgeRuntimeCli(args: readonly string[]): Promise<number> {
  const command = parseEdgeRuntimeCli(args);
  if (command.kind === "version") {
    console.log(command.output);
    return 0;
  }
  if (command.kind === "bundle-function") {
    try {
      const receipt = await executeBundleFunction(command.options);
      console.log(JSON.stringify(receipt));
      return 0;
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(JSON.stringify({ ok: false, error: message }));
      return 1;
    }
  }
  if (command.kind === "error") {
    console.error(command.message);
    return 2;
  }
  await startEdgeRuntimeServer();
  return 0;
}

if (import.meta.main) {
  const exitCode = await runEdgeRuntimeCli(Bun.argv.slice(2));
  if (exitCode !== 0) process.exit(exitCode);
}
