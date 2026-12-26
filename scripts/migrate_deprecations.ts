#!/usr/bin/env bun
import { resolve } from "node:path";
import {
  DEPRECATION_REGISTRY,
  currentCompilerVersion,
  evaluateDeprecationLifecycle,
} from "../packages/compiler/src/deprecations.ts";
import { migrateProject } from "../packages/compiler/src/migrations.ts";

interface CliOptions {
  rootDir: string;
  write: boolean;
  json: boolean;
  showRuntimeChecklist: boolean;
  fromVersion?: string;
  toVersion?: string;
}

function parseArgs(argv: readonly string[]): CliOptions {
  let rootDir = process.cwd();
  let write = false;
  let json = false;
  let showRuntimeChecklist = false;
  let fromVersion: string | undefined;
  let toVersion: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      console.log(`SupaCloud Deprecation Migration Helper

Usage:
  bun scripts/migrate_deprecations.ts [options]

Options:
  --root, -r <dir>       Target project root directory (default: current working directory)
  --write                Apply codemod edits to disk (preview / dry-run by default)
  --from-version <ver>   Optional source-format checkpoint start (e.g. 0.11.0)
  --to-version <ver>     Optional source-format checkpoint end (e.g. 0.15.0)
  --runtime-checklist    Print P2 zero-usage runtime retirement checklist (Edge Epoch, Storage, API keys, Secrets)
  --json                 Print machine-readable JSON output
  --help, -h             Show this help`);
      process.exit(0);
    } else if ((arg === "--root" || arg === "-r") && argv[i + 1]) {
      rootDir = resolve(process.cwd(), argv[++i]!);
    } else if (arg === "--write") {
      write = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--runtime-checklist") {
      showRuntimeChecklist = true;
    } else if (arg === "--from-version" && argv[i + 1]) {
      fromVersion = argv[++i];
    } else if (arg === "--to-version" && argv[i + 1]) {
      toVersion = argv[++i];
    } else if (arg && !arg.startsWith("-")) {
      rootDir = resolve(process.cwd(), arg);
    } else {
      throw new Error(`Unsupported option: ${arg ?? ""}`);
    }
  }

  return {
    rootDir,
    write,
    json,
    showRuntimeChecklist,
    ...(fromVersion === undefined ? {} : { fromVersion }),
    ...(toVersion === undefined ? {} : { toVersion }),
  };
}

function runtimeChecklistLines(): string[] {
  return [
    "P2 Runtime Zero-Usage Verification Checklist (Operator-Controlled):",
    "  1. Legacy API Keys (HS256 anon/service_role):",
    "     - Check Prometheus counter: supacloud_legacy_api_key_uses_total == 0 over a full client/job cycle.",
    "     - Retire via: SUPACLOUD_LEGACY_API_KEYS_ENABLED=false",
    "  2. Legacy Project Ref Header & Storage Tenant Prefix:",
    "     - supa-<ref> storage directories and S3 buckets are physically retired onto canonical supacloud-<ref>.",
    "     - Audit remaining external x-project-ref callers and migrate them to Host-based routing or x-supacloud-project-ref.",
    "  3. Legacy Edge Runtime Compat Epoch (compat_epoch=1):",
    "     - Inspect /api/v1/edge/check or /config for deprecation_warning entries.",
    "     - Re-bundle affected functions with @supacloud/compiler (zero-eval) before bumping EDGE_RUNTIME_MIN_COMPAT_EPOCH.",
    "  4. Legacy Secret Envelope (enc:v1: -> enc:v2:):",
    "     - Re-encrypt remaining enc:v1: rows and verify zero rows remain before disabling v1 decryption.",
    "  5. Legacy /v1/storage/* Control-Plane & Media-Transform Prefix:",
    "     - Check Prometheus counter: supacloud_legacy_v1_storage_requests_total{outcome=\"served\"} == 0 over a full client/SDK cycle.",
    "     - Retire via: SUPACLOUD_LEGACY_V1_STORAGE_ENABLED=false (returns 410 LEGACY_STORAGE_PREFIX_RETIRED; S3 protocol /v1/storage/{ref}/s3/* stays active).",
    "  6. Legacy POST /v1/projects/{ref}/database/sql Endpoint:",
    "     - Check Prometheus counter: supacloud_legacy_database_sql_requests_total{outcome=\"served\"} == 0.",
    "     - Stage 1 (block implicit write inference): SUPACLOUD_LEGACY_DATABASE_SQL_IMPLICIT_WRITE_ENABLED=false",
    "     - Stage 2 (retire endpoint after zero traffic): SUPACLOUD_LEGACY_DATABASE_SQL_ENABLED=false",
    "  7. Physically Retired Transitional Control-Plane Aliases & Bare Management /functions/v1 Fallback:",
    "     - Ensure external automation uses /v1/projects/{ref}/auth/templates, /v1/projects/{ref}/storage/config, /v1/projects/{ref}/auth/users/generate-link, /v1/projects/{ref}/auth/users/{user_id}/factors/{factor_id}, and /v1/projects/{ref}/storage/vector/{operation}.",
    "     - Ensure Edge Function callers target the tenant data-plane API origin (endpoints.api.origin) rather than Management HTTP /functions/v1/*.",
  ];
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const compilerVersion = currentCompilerVersion();
  const registryStatus = DEPRECATION_REGISTRY.map((entry) => {
    const evaluation = evaluateDeprecationLifecycle(entry, { compilerVersion });
    return {
      errorCode: entry.errorCode,
      diagnosticCode: entry.diagnosticCode,
      introducedIn: entry.introducedIn,
      removeIn: entry.removeIn,
      stage: evaluation.stage,
      migrationId: entry.migrationId ?? null,
    };
  });

  const migrationResult = await migrateProject({
    rootDir: options.rootDir,
    write: options.write,
    ...(options.fromVersion === undefined ? {} : { fromVersion: options.fromVersion }),
    ...(options.toVersion === undefined ? {} : { toVersion: options.toVersion }),
  });

  if (options.json) {
    console.log(JSON.stringify({
      compilerVersion,
      rootDir: options.rootDir,
      registry: registryStatus,
      migration: migrationResult,
      ...(options.showRuntimeChecklist ? { runtimeChecklist: runtimeChecklistLines() } : {}),
    }, null, 2));
  } else {
    console.log(`SupaCloud Deprecation Migration (compiler ${compilerVersion})`);
    console.log(`Target root: ${options.rootDir}`);
    console.log(`Mode: ${options.write ? "WRITE" : "DRY-RUN (preview only; pass --write to apply)"}`);
    console.log("");
    console.log("Active Compiler Deprecation Registry:");
    for (const row of registryStatus) {
      const codemod = row.migrationId ? `codemod=${row.migrationId}` : "manual";
      console.log(`  - ${row.errorCode} (${row.diagnosticCode}): ${row.stage}, removeIn=${row.removeIn} [${codemod}]`);
    }
    console.log("");
    const verb = migrationResult.write ? "Updated" : "Would update";
    console.log(`${verb} ${migrationResult.changedFiles.length} file(s):`);
    for (const file of migrationResult.files) {
      if (file.changed) {
        console.log(`  - ${file.file} (${file.replacements} replacement(s))`);
      }
    }
    if (migrationResult.issues.length > 0) {
      console.log("");
      console.log(`Manual action required (${migrationResult.issues.length} issue(s)):`);
      for (const issue of migrationResult.issues) {
        console.log(`  - ${issue.file}:${issue.line ?? 0} [${issue.code}] ${issue.message}`);
      }
    } else if (migrationResult.changedFiles.length === 0) {
      console.log("  (no source changes required)");
    }
    console.log("");
    console.log("Next verification step:");
    console.log("  supacloud-compiler check --strict-deprecations");
    if (options.showRuntimeChecklist) {
      console.log("");
      for (const line of runtimeChecklistLines()) {
        console.log(line);
      }
    }
  }

  if (migrationResult.issues.length > 0) {
    process.exitCode = 1;
  }
}

if (import.meta.main) {
  await main();
}
