#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { databaseSources, emitDatabaseSourceRls } from "./source-contracts";

export async function databaseSourcesMain(args: string[]): Promise<number> {
  const action = args[0];
  if (action === "emit-rls") {
    let root = ".";
    let writeMigration = false;
    let outFile: string | undefined;
    for (let i = 1; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === "--root") {
        const next = args[i + 1];
        if (!next || next.startsWith("-")) throw new Error("Usage: supacloud-db emit-rls [--root project] [--write-migration] [--out file.sql]");
        root = next;
        i += 1;
      } else if (arg === "--write-migration") {
        writeMigration = true;
      } else if (arg === "--out") {
        const next = args[i + 1];
        if (!next || next.startsWith("-")) throw new Error("Usage: supacloud-db emit-rls [--root project] [--write-migration] [--out file.sql]");
        outFile = next;
        i += 1;
      } else {
        throw new Error("Usage: supacloud-db emit-rls [--root project] [--write-migration] [--out file.sql]");
      }
    }
    const result = await emitDatabaseSourceRls(root, {
      writeMigration,
      ...(outFile !== undefined ? { outFile } : {}),
    });
    console.log(JSON.stringify(result, null, 2));
    return 0;
  }

  const [, flag, root] = args;
  if (!["assess", "check", "generate"].includes(action ?? "") || (args.length !== 1
    && (args.length !== 3 || flag !== "--root" || !root || root.startsWith("-")))) {
    throw new Error("Usage: supacloud-db <assess|check|generate|emit-rls> [--root project]");
  }
  if (action !== "assess" && action !== "check" && action !== "generate") throw new Error("Invalid action");
  const report = await databaseSources(root ?? ".", action);
  console.log(JSON.stringify(report, null, 2));
  return action === "assess" || report.ok ? 0 : 1;
}

if (process.argv[1] && existsSync(process.argv[1])
  && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { process.exitCode = await databaseSourcesMain(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof Error ? error.message : "Database source check failed");
    process.exitCode = 1;
  }
}
