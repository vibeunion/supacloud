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
  --runtime-checklist    Print runtime direct-cutover & safety precondition checklist (Edge Epoch, Storage, API keys, Secrets)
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
    "Runtime Direct-Cutover & Safety Precondition Checklist:",
    "  1. Legacy API Keys (HS256 anon/service_role):",
    "     - Verify hard prerequisites (ES256 JWT_KEYS + active sb_publishable_* & sb_secret_*) via GET /v1/projects/{ref}/api-keys/legacy-policy.",
    "     - Retire directly via PATCH /v1/projects/{ref}/api-keys/legacy-policy ({ \"legacy_api_keys_enabled\": false }) or SUPACLOUD_LEGACY_API_KEYS_ENABLED=false.",
    "  2. Retired x-project-ref Header & Legacy Storage Tenant Prefix:",
    "     - supa-<ref> storage directories and S3 buckets are physically retired onto canonical supacloud-<ref>.",
    "     - Internal routing uses canonical x-supacloud-project-ref exclusively; external x-project-ref is stripped at ingress.",
    "  3. Retired Edge Runtime Compat Epoch (compat_epoch=1):",
    "     - worker-supervisor enforces min_compat_epoch >= 2 (COMPAT_EPOCH_RETIRED / HTTP 503 for compat_epoch < 2).",
    "  4. Retired Secret Envelope v1 (enc:v1: -> enc:v2:):",
    "     - supacloud-meta-db init-db (and supacloud-platformd migrate-secret-envelopes --apply) idempotently re-encrypts enc:v1: rows to enc:v2: with HKDF+AAD; runtime decryption accepts enc:v2: only.",
    "  5. Retired /v1/storage/* Non-S3 Prefix & POST /v1/projects/{ref}/database/sql:",
    "     - Non-S3 /v1/storage/* returns 410 LEGACY_STORAGE_PREFIX_RETIRED with Link successor headers (/v1/projects/{ref}/storage/*, /v1/platform/storage/*, /storage/v1/*); S3 protocol /v1/storage/{ref}/s3/* stays active.",
    "     - POST /v1/projects/{ref}/database/sql (& /cancel) returns 410 LEGACY_DATABASE_SQL_RETIRED; use POST /v1/projects/{ref}/database/query with explicit mode (read | migration | admin).",
    "  6. Physically Retired Transitional Control-Plane Aliases & Bare Management /functions/v1 Fallback:",
    "     - Use /v1/projects/{ref}/auth/templates, /v1/projects/{ref}/storage/config, /v1/projects/{ref}/auth/users/generate-link, /v1/projects/{ref}/auth/users/{user_id}/factors/{factor_id}, and /v1/projects/{ref}/storage/vector/{operation}.",
    "     - Invoke Edge Functions via the tenant data-plane API origin (endpoints.api.origin) rather than Management HTTP /functions/v1/*.",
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
