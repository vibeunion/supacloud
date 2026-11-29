import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

export interface AppDatabaseCheck {
  name: "database-source-contracts";
  layer: "source";
  ok: boolean;
  detail: string;
  /** `source` when the checker reports; `runtime` when that checker cannot run. */
  layer: "source" | "runtime";
}

const CHECK_ENTRY = `
import { createRequire } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
const root = process.argv[1];
const cli = createRequire(join(root, "package.json")).resolve("@supacloud/db/source-contracts-cli");
process.argv = [process.execPath, cli, "check", "--root", root];
await import(pathToFileURL(cli).href);
`;

/** Use the project's installed tool, not arbitrary package scripts or remote database access. */
export function checkAppDatabaseSources(projectRoot: string): AppDatabaseCheck | undefined {
  const root = resolve(projectRoot);
  if (!existsSync(join(root, "database.sources.json"))) return;
  const name = "database-source-contracts";
  try {
    // Resolve on the host runtime: a compiled CLI has its own embedded module filesystem.
    const result = Bun.spawnSync([
      process.versions.bun ? "bun" : process.execPath,
      ...(process.versions.bun ? ["--no-env-file"] : ["--input-type=module"]),
      "--eval", CHECK_ENTRY, "--", root,
    ], { cwd: root, timeout: 30_000 });
    const stdout = result.stdout ? result.stdout.toString() : "";
    const report: unknown = JSON.parse(stdout);
    if (!report || typeof report !== "object" || !("scope" in report)
      || report.scope !== "local-source-contracts" || !("ok" in report)
      || typeof report.ok !== "boolean" || !("findings" in report) || !Array.isArray(report.findings)) {
      throw new Error("Invalid database source check response");
    }
    const messages: string[] = [];
    for (const finding of report.findings) {
      if (!finding || typeof finding !== "object" || !("file" in finding) || typeof finding.file !== "string"
        || !("message" in finding) || typeof finding.message !== "string") throw new Error("Invalid source finding");
      messages.push(`${finding.file}: ${finding.message}`);
    }
    return {
      name,
      layer: "source",
      ok: (result.exitCode === 0 || result.success) && report.ok && !messages.length,
      detail: messages.join("\n") || ((result.exitCode === 0 || result.success) && report.ok ? "Offline database contracts and boundaries are current" : "Database source check failed"),
    };
  } catch {
    return {
      name,
      layer: "runtime",
      ok: false,
      detail: "Cannot run the project database checker. Install the project runtime and @supacloud/db with source-contracts support, then run `supacloud-db check --root .` for diagnostics.",
    };
  }
}
