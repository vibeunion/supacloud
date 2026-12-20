import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

function resolveBinary(): string {
  const fromEnv = process.env["SUPACLOUD_PLATFORMD_BIN"];
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const candidates: string[] = [
    "/usr/local/bin/supacloud-platformd",
    "/opt/supacloud/current/core/bin/supacloud-platformd",
    path.resolve(process.cwd(), "crates/target/release/supacloud-platformd"),
    path.resolve(process.cwd(), "crates/target/debug/supacloud-platformd"),
    path.resolve(process.cwd(), "../../crates/target/release/supacloud-platformd"),
    path.resolve(process.cwd(), "../../crates/target/debug/supacloud-platformd"),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return "supacloud-platformd";
}

function main(): number {
  const cliArgs: string[] = process.argv.slice(2);
  const isInspect: boolean = cliArgs.includes("--inspect");
  const dsn: string = (process.env["DATABASE_URL"] ?? "").trim();
  const fp: string = (process.env["SUPACLOUD_TASK_OUTPUT_CONTROL_FINGERPRINT"] ?? "").trim();
  if (!dsn || (!isInspect && !/^[0-9a-f]{64}$/i.test(fp))) {
    console.error(JSON.stringify({ schema_version: 1, code: "TASK_OUTPUT_RETENTION_FAILED" }));
    return 1;
  }
  const res = spawnSync(resolveBinary(), ["task-output-retention", ...cliArgs], {
    env: process.env,
    encoding: "utf8",
  });
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  if (res.status === 0) return 0;
  if (!res.stderr) {
    console.error(JSON.stringify({ schema_version: 1, code: "TASK_OUTPUT_RETENTION_FAILED" }));
  }
  return res.status ?? 1;
}

process.exitCode = main();
