/**
 * Zero-Password-Reset Project Migration Orchestrator for Zero-Fork FerrisKey (`v0.10.2`) OIDC 2.1 + PKCE
 *
 * Usage:
 *   bun run migrate:ferriskey -- --ref <project_ref> [options]
 *   bun --no-env-file scripts/migrate_project_to_ferriskey.ts --preflight-only --project-dir <app_dir>
 */

import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, join, relative, resolve } from "node:path";

type FetchTransport = (
  input: RequestInfo | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface LegacyGoTrueAuthFinding {
  code: "legacy_gotrue_password_auth" | "service_role_exposed_to_frontend";
  severity: "warning" | "blocker";
  file: string;
  line: number;
  match: string;
  hint: string;
}

export interface SourcePreflightSummary {
  project_dir: string;
  scanned_files: number;
  legacy_auth_warnings: number;
  service_role_blockers: number;
  findings: LegacyGoTrueAuthFinding[];
}

export interface MigrationAuditSummary {
  total_source_users: number;
  eligible_users: number;
  migrated_users: number;
  skipped_deleted: number;
  skipped_anonymous: number;
  bcrypt_preserved_count: number;
  passwordless_count: number;
  unsupported_hash_count: number;
  sanitized_colon_roles: number;
}

export interface CutoverVerificationSummary {
  project_url: string;
  discovery_url: string;
  issuer: string;
  jwks_url: string;
  signing_algorithms: string[];
  retired_signup_status: number;
  retired_signup_code: string | null;
}

export interface ProjectFerrisKeyMigrationOptions {
  ref?: string;
  apiUrl?: string;
  token?: string;
  projectDir?: string;
  preflightOnly?: boolean;
  strictPreflight?: boolean;
  provision?: boolean;
  allowedRedirectUris?: string[];
  executeOnline?: boolean;
  allowUnsupportedHashes?: boolean;
  includeUnconfirmed?: boolean;
  includeAnonymous?: boolean;
  includeDeleted?: boolean;
  projectUrl?: string;
  verifyCutover?: boolean;
  fetchFn?: FetchTransport;
}

export interface ProjectFerrisKeyMigrationReceipt {
  ok: boolean;
  mode: "preflight-only" | "dry-run" | "online-import";
  project_ref: string | null;
  target_realm: string | null;
  blocked_reason?: string;
  stages_completed: string[];
  source_preflight?: SourcePreflightSummary;
  ferriskey_status?: {
    realm: string;
    issuer: string;
    ferriskey_configured: boolean;
    projected_users_count: number;
    enabled_domestic_channels: string[];
  };
  provision_receipt?: {
    realm: string;
    public_client_id: string;
    live_applied: boolean;
  };
  dry_run_summary?: MigrationAuditSummary;
  online_import?: {
    online_imported: number;
    bcrypt_csv_rows: number;
    ferris_ctl_command: string[];
    summary: MigrationAuditSummary;
  };
  cutover_verification?: CutoverVerificationSummary;
}

const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".svelte-kit",
  ".supacloud",
  ".supacloud-lite",
  "target",
  "coverage",
]);

const LEGACY_AUTH_LINE_PATTERNS: readonly RegExp[] = [
  /\.auth\.(?:signInWithPassword|signUp|resetPasswordForEmail|reauthenticate)\s*\(/,
  /\/auth\/v1\/(?:signup|recover|magiclink|reauthenticate)\b/i,
  /\bgrant_type=password\b/i,
];

const BCRYPT_REDACT_RE = /\$2[aby]\$\d{2}\$[./A-Za-z0-9]{50,56}/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function trimSlash(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

export function redactSensitiveText(
  input: string,
  secrets: readonly (string | undefined)[] = [],
): string {
  let sanitized = input.replace(BCRYPT_REDACT_RE, "[REDACTED_BCRYPT_HASH]");
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 6) {
      sanitized = sanitized.split(trimmed).join("[REDACTED_TOKEN]");
    }
  }
  return sanitized;
}

async function collectCandidateFiles(
  rootDir: string,
  maxDepth = 6,
  depth = 0,
): Promise<string[]> {
  if (depth > maxDepth) return [];
  let entries: string[];
  try {
    entries = await readdir(rootDir);
  } catch {
    return [];
  }
  const files: string[] = [];
  for (const entry of entries.sort()) {
    if (SKIP_DIRS.has(entry)) continue;
    const full = join(rootDir, entry);
    const info = await lstat(full).catch(() => null);
    if (!info || info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      files.push(...(await collectCandidateFiles(full, maxDepth, depth + 1)));
    } else if (info.isFile()) {
      files.push(full);
    }
  }
  return files;
}

function containsServiceRoleExposure(
  line: string,
  relPath: string,
): string | null {
  if (
    /(?:VITE|NEXT_PUBLIC|NUXT_PUBLIC|ASTRO_PUBLIC|PUBLIC)_SUPABASE_SERVICE_ROLE_KEY\b/.test(
      line,
    )
  ) {
    return "PUBLIC_*_SUPABASE_SERVICE_ROLE_KEY";
  }
  if (
    /(?:import\.meta\.env|process\.env)\s*(?:\.|\[\s*["'])SUPABASE_SERVICE_ROLE_KEY\b/.test(
      line,
    )
  ) {
    return "SUPABASE_SERVICE_ROLE_KEY";
  }
  const base = basename(relPath);
  if (
    ((base.startsWith(".env") && !base.includes("example")) ||
      base === "supacloud.json" ||
      base === "supacloud.jsonc") &&
    /\bSUPABASE_SERVICE_ROLE_KEY\b/.test(line)
  ) {
    return "SUPABASE_SERVICE_ROLE_KEY";
  }
  return null;
}

export async function scanProjectForLegacyGoTrueAuth(
  projectDir: string,
): Promise<SourcePreflightSummary> {
  const absRoot = resolve(projectDir);
  const candidateFiles = new Set<string>();
  for (const subDir of [
    "src",
    "app",
    "pages",
    "routes",
    "lib",
    "components",
    "web",
  ]) {
    for (const file of await collectCandidateFiles(join(absRoot, subDir), 6)) {
      candidateFiles.add(file);
    }
  }
  for (const topName of [
    "index.html",
    "supacloud.json",
    "supacloud.jsonc",
    ".env",
    ".env.production",
  ]) {
    const topCandidate = join(absRoot, topName);
    const info = await lstat(topCandidate).catch(() => null);
    if (info?.isFile() && !info.isSymbolicLink()) {
      candidateFiles.add(topCandidate);
    }
  }

  const findings: LegacyGoTrueAuthFinding[] = [];
  let scannedFiles = 0;

  for (const filePath of [...candidateFiles].sort()) {
    const isCodeFile = /\.(?:ts|tsx|js|jsx|mjs|svelte|vue|astro)$/i.test(
      filePath,
    );
    const isConfigOrEnv =
      /\.(?:html|json|jsonc)$/i.test(filePath) ||
      basename(filePath).startsWith(".env");
    if (!isCodeFile && !isConfigOrEnv) continue;

    const raw = await readFile(filePath, "utf8").catch(() => null);
    if (raw === null) continue;
    scannedFiles += 1;

    const rel = relative(absRoot, filePath).replaceAll("\\", "/");
    const lines = raw.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx += 1) {
      const line = lines[idx] ?? "";
      const srMatch = containsServiceRoleExposure(line, rel);
      if (srMatch) {
        findings.push({
          code: "service_role_exposed_to_frontend",
          severity: "blocker",
          file: rel,
          line: idx + 1,
          match: srMatch,
          hint: "Remove service_role credentials from browser/frontend sources; use sb_publishable_* on clients.",
        });
      }
      if (!isCodeFile) continue;
      for (const pattern of LEGACY_AUTH_LINE_PATTERNS) {
        const hit = line.match(pattern);
        if (hit?.[0]) {
          findings.push({
            code: "legacy_gotrue_password_auth",
            severity: "warning",
            file: rel,
            line: idx + 1,
            match: hit[0].trim(),
            hint: "Replace with SupaCloudFerrisKeyOidcClient (@supacloud/js) Authorization Code + PKCE S256 flow.",
          });
          break;
        }
      }
    }
  }

  return {
    project_dir: absRoot,
    scanned_files: scannedFiles,
    legacy_auth_warnings: findings.filter(
      (f) => f.code === "legacy_gotrue_password_auth",
    ).length,
    service_role_blockers: findings.filter(
      (f) => f.code === "service_role_exposed_to_frontend",
    ).length,
    findings,
  };
}

function normalizeAuditSummary(raw: unknown): MigrationAuditSummary {
  const rec = isRecord(raw) ? raw : {};
  const num = (key: string): number => {
    const val = rec[key];
    return typeof val === "number" && Number.isFinite(val) ? val : 0;
  };
  const eligible = num("eligible_users");
  const migrated = num("migrated_users");
  return {
    total_source_users: num("total_source_users"),
    eligible_users: eligible || migrated,
    migrated_users: migrated || eligible,
    skipped_deleted: num("skipped_deleted"),
    skipped_anonymous: num("skipped_anonymous"),
    bcrypt_preserved_count: num("bcrypt_preserved_count"),
    passwordless_count: num("passwordless_count"),
    unsupported_hash_count: num("unsupported_hash_count"),
    sanitized_colon_roles: num("sanitized_colon_roles"),
  };
}

async function requestJson(
  fetchImpl: FetchTransport,
  url: string,
  init: RequestInit,
  secrets: readonly (string | undefined)[],
  label: string,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const resp = await fetchImpl(url, init);
  const rawText = await resp.text();
  let parsed: unknown = {};
  if (rawText.trim()) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      parsed = { raw: redactSensitiveText(rawText, secrets) };
    }
  }
  if (!resp.ok) {
    const safeMsg = redactSensitiveText(
      rawText || resp.statusText || "HTTP error",
      secrets,
    );
    throw new Error(`${label} failed with HTTP ${resp.status}: ${safeMsg}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`${label} returned a non-object JSON payload`);
  }
  return { status: resp.status, data: parsed };
}

export async function runProjectFerrisKeyMigration(
  options: ProjectFerrisKeyMigrationOptions,
): Promise<ProjectFerrisKeyMigrationReceipt> {
  const preflightOnly = options.preflightOnly === true;
  const executeOnline = !preflightOnly && options.executeOnline === true;
  const mode: ProjectFerrisKeyMigrationReceipt["mode"] = preflightOnly
    ? "preflight-only"
    : executeOnline
      ? "online-import"
      : "dry-run";
  const ref = options.ref?.trim() || null;
  const stagesCompleted: string[] = [];
  const fetchImpl = options.fetchFn ?? globalThis.fetch.bind(globalThis);
  const secrets = [options.token];

  let sourcePreflight: SourcePreflightSummary | undefined;
  if (options.projectDir?.trim()) {
    sourcePreflight = await scanProjectForLegacyGoTrueAuth(options.projectDir);
    stagesCompleted.push("source_preflight");
    if (sourcePreflight.service_role_blockers > 0) {
      return {
        ok: false,
        mode,
        project_ref: ref,
        target_realm: ref,
        blocked_reason: "SERVICE_ROLE_EXPOSED_IN_FRONTEND",
        stages_completed: stagesCompleted,
        source_preflight: sourcePreflight,
      };
    }
    if (options.strictPreflight && sourcePreflight.legacy_auth_warnings > 0) {
      return {
        ok: false,
        mode,
        project_ref: ref,
        target_realm: ref,
        blocked_reason: "LEGACY_GOTRUE_AUTH_CALLS_PRESENT",
        stages_completed: stagesCompleted,
        source_preflight: sourcePreflight,
      };
    }
  }

  if (preflightOnly) {
    if (!sourcePreflight) {
      throw new Error("--preflight-only requires --project-dir <path>");
    }
    return {
      ok: true,
      mode,
      project_ref: ref,
      target_realm: ref,
      stages_completed: stagesCompleted,
      source_preflight: sourcePreflight,
    };
  }

  if (!ref || !/^[a-z0-9][a-z0-9_-]{1,62}$/i.test(ref)) {
    throw new Error("A valid project --ref <project_ref> is required");
  }
  const token = options.token?.trim();
  if (!token) {
    throw new Error(
      "Management API token is required via --token or MASTER_TOKEN",
    );
  }
  const apiUrl = trimSlash(options.apiUrl || "http://127.0.0.1:9090");
  const authHeaders: Record<string, string> = {
    authorization: `Bearer ${token}`,
    accept: "application/json",
    "content-type": "application/json",
  };

  // Stage 2: Status Check
  const statusRes = await requestJson(
    fetchImpl,
    `${apiUrl}/v1/projects/${encodeURIComponent(ref)}/auth/ferriskey`,
    { method: "GET", headers: authHeaders },
    secrets,
    "GET /auth/ferriskey",
  );
  if (
    statusRes.data["engine"] !== "ferriskey" ||
    statusRes.data["project_ref"] !== ref
  ) {
    throw new Error(
      `Project '${ref}' is not running in Zero-Fork FerrisKey mode`,
    );
  }
  const realm =
    typeof statusRes.data["realm"] === "string" ? statusRes.data["realm"] : ref;
  const enabledChannels = Array.isArray(statusRes.data["domestic_channels"])
    ? statusRes.data["domestic_channels"]
        .filter(isRecord)
        .filter(
          (ch) => ch["enabled"] === true && typeof ch["alias"] === "string",
        )
        .map((ch) => String(ch["alias"]))
    : [];
  const ferriskeyStatus = {
    realm,
    issuer:
      typeof statusRes.data["issuer"] === "string"
        ? statusRes.data["issuer"]
        : `/realms/${realm}`,
    ferriskey_configured: statusRes.data["ferriskey_configured"] === true,
    projected_users_count:
      typeof statusRes.data["projected_users_count"] === "number"
        ? statusRes.data["projected_users_count"]
        : 0,
    enabled_domestic_channels: enabledChannels,
  };
  stagesCompleted.push("status_check");

  // Stage 3: Optional Live Realm & JWKS / Abyss / Aegis Provisioning
  let provisionReceipt: ProjectFerrisKeyMigrationReceipt["provision_receipt"];
  if (options.provision) {
    const provBody: Record<string, unknown> = { apply_live: true };
    if (options.allowedRedirectUris && options.allowedRedirectUris.length > 0) {
      provBody["allowed_redirect_uris"] = options.allowedRedirectUris;
    }
    const provRes = await requestJson(
      fetchImpl,
      `${apiUrl}/v1/projects/${encodeURIComponent(ref)}/auth/ferriskey/provision`,
      { method: "POST", headers: authHeaders, body: JSON.stringify(provBody) },
      secrets,
      "POST /auth/ferriskey/provision",
    );
    const bp = isRecord(provRes.data["blueprint"])
      ? provRes.data["blueprint"]
      : null;
    const pubClient =
      bp && isRecord(bp["public_web_client"]) ? bp["public_web_client"] : null;
    provisionReceipt = {
      realm: bp && typeof bp["realm"] === "string" ? bp["realm"] : realm,
      public_client_id:
        pubClient && typeof pubClient["client_id"] === "string"
          ? pubClient["client_id"]
          : `${realm}-web`,
      live_applied: isRecord(provRes.data["live_receipt"]),
    };
    stagesCompleted.push("realm_provision");
  }

  // Stage 4: Mandatory Dry-Run Pre-Audit
  const commonMigFlags = {
    include_unconfirmed: options.includeUnconfirmed !== false,
    include_anonymous: options.includeAnonymous === true,
    include_deleted: options.includeDeleted === true,
  };
  const dryRunRes = await requestJson(
    fetchImpl,
    `${apiUrl}/v1/projects/${encodeURIComponent(ref)}/auth/migrate-ferriskey`,
    {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        dry_run: true,
        execute_online: false,
        ...commonMigFlags,
      }),
    },
    secrets,
    "POST /auth/migrate-ferriskey (dry_run)",
  );
  const dryRunSummary = normalizeAuditSummary(dryRunRes.data["summary"]);
  stagesCompleted.push("migration_dry_run");

  if (
    executeOnline &&
    dryRunSummary.unsupported_hash_count > 0 &&
    !options.allowUnsupportedHashes
  ) {
    return {
      ok: false,
      mode,
      project_ref: ref,
      target_realm: realm,
      blocked_reason: `UNSUPPORTED_PASSWORD_HASHES:${dryRunSummary.unsupported_hash_count}`,
      stages_completed: stagesCompleted,
      ...(sourcePreflight ? { source_preflight: sourcePreflight } : {}),
      ferriskey_status: ferriskeyStatus,
      ...(provisionReceipt ? { provision_receipt: provisionReceipt } : {}),
      dry_run_summary: dryRunSummary,
    };
  }

  // Stage 5: Optional Online Zero-Password-Reset Bcrypt Import
  let onlineImport: ProjectFerrisKeyMigrationReceipt["online_import"];
  if (executeOnline) {
    const onlineRes = await requestJson(
      fetchImpl,
      `${apiUrl}/v1/projects/${encodeURIComponent(ref)}/auth/migrate-ferriskey`,
      {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          dry_run: false,
          execute_online: true,
          ...commonMigFlags,
        }),
      },
      secrets,
      "POST /auth/migrate-ferriskey (execute_online)",
    );
    const rawCmd = Array.isArray(onlineRes.data["ferris_ctl_command"])
      ? onlineRes.data["ferris_ctl_command"]
          .filter((item): item is string => typeof item === "string")
          .map((item) => redactSensitiveText(item, secrets))
      : [];
    onlineImport = {
      online_imported:
        typeof onlineRes.data["online_imported"] === "number"
          ? onlineRes.data["online_imported"]
          : 0,
      bcrypt_csv_rows:
        typeof onlineRes.data["bcrypt_csv_rows"] === "number"
          ? onlineRes.data["bcrypt_csv_rows"]
          : 0,
      ferris_ctl_command: rawCmd,
      summary: normalizeAuditSummary(onlineRes.data["summary"]),
    };
    stagesCompleted.push("online_import");
  }

  // Stage 6: Optional Live Cutover Verification (OIDC Discovery, ES256 JWKS & 410 UPGRADE_TO_OIDC_PKCE)
  let cutoverVerification: CutoverVerificationSummary | undefined;
  if (options.verifyCutover) {
    const rawProjectUrl = options.projectUrl?.trim();
    if (!rawProjectUrl) {
      throw new Error(
        "--verify-cutover requires --project-url <https://api.example.com>",
      );
    }
    const projectUrl = trimSlash(rawProjectUrl);
    const discoveryCandidates = [
      `${projectUrl}/realms/${encodeURIComponent(realm)}/.well-known/openid-configuration`,
      `${projectUrl}/auth/v1/.well-known/openid-configuration`,
    ];
    let discoveryUrl = discoveryCandidates[0]!;
    let discoveryDoc: Record<string, unknown> | null = null;
    for (const candidate of discoveryCandidates) {
      const resp = await fetchImpl(candidate, {
        headers: { accept: "application/json" },
      });
      if (resp.ok) {
        const doc: unknown = await resp.json();
        if (isRecord(doc) && typeof doc["issuer"] === "string") {
          discoveryUrl = candidate;
          discoveryDoc = doc;
          break;
        }
      }
    }
    if (!discoveryDoc) {
      throw new Error(
        `OIDC discovery probe failed across ${discoveryCandidates.join(", ")}`,
      );
    }
    const jwksUrl =
      typeof discoveryDoc["jwks_uri"] === "string"
        ? discoveryDoc["jwks_uri"]
        : `${projectUrl}/realms/${encodeURIComponent(realm)}/protocol/openid-connect/certs`;
    const jwksRes = await requestJson(
      fetchImpl,
      jwksUrl,
      { method: "GET", headers: { accept: "application/json" } },
      secrets,
      "GET jwks_uri",
    );
    const keys = Array.isArray(jwksRes.data["keys"])
      ? jwksRes.data["keys"].filter(isRecord)
      : [];
    const algs = [
      ...new Set(
        keys
          .map((k) => (typeof k["alg"] === "string" ? k["alg"] : ""))
          .filter(
            (alg) => alg === "ES256" || alg === "RS256" || alg === "EdDSA",
          ),
      ),
    ];
    if (algs.length === 0) {
      throw new Error(
        `Realm JWKS at ${jwksUrl} did not advertise any asymmetric ES256/RS256/EdDSA signing key`,
      );
    }

    const retiredResp = await fetchImpl(`${projectUrl}/auth/v1/signup`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify({}),
    });
    const retiredRaw = await retiredResp.text();
    let retiredCode: string | null = null;
    if (retiredRaw.trim()) {
      try {
        const parsedRetired: unknown = JSON.parse(retiredRaw);
        if (
          isRecord(parsedRetired) &&
          typeof parsedRetired["code"] === "string"
        ) {
          retiredCode = parsedRetired["code"];
        }
      } catch {
        retiredCode = null;
      }
    }
    if (retiredResp.status !== 410 || retiredCode !== "UPGRADE_TO_OIDC_PKCE") {
      throw new Error(
        `Expected retired POST /auth/v1/signup to return 410 UPGRADE_TO_OIDC_PKCE, got HTTP ${retiredResp.status} (${retiredCode ?? "no-code"})`,
      );
    }

    cutoverVerification = {
      project_url: projectUrl,
      discovery_url: discoveryUrl,
      issuer: String(discoveryDoc["issuer"]),
      jwks_url: jwksUrl,
      signing_algorithms: algs,
      retired_signup_status: retiredResp.status,
      retired_signup_code: retiredCode,
    };
    stagesCompleted.push("cutover_verification");
  }

  return {
    ok: true,
    mode,
    project_ref: ref,
    target_realm: realm,
    stages_completed: stagesCompleted,
    ...(sourcePreflight ? { source_preflight: sourcePreflight } : {}),
    ferriskey_status: ferriskeyStatus,
    ...(provisionReceipt ? { provision_receipt: provisionReceipt } : {}),
    dry_run_summary: dryRunSummary,
    ...(onlineImport ? { online_import: onlineImport } : {}),
    ...(cutoverVerification
      ? { cutover_verification: cutoverVerification }
      : {}),
  };
}

export interface ParsedMigrateCliArgs {
  help: boolean;
  json: boolean;
  options: ProjectFerrisKeyMigrationOptions;
}

export function parseMigrateFerrisKeyCliArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): ParsedMigrateCliArgs {
  const redirectUris: string[] = [];
  const token = env["MASTER_TOKEN"] || env["SUPACLOUD_MASTER_TOKEN"];
  const options: ProjectFerrisKeyMigrationOptions = {
    apiUrl: env["SUPACLOUD_API_URL"] || "http://127.0.0.1:9090",
    ...(token === undefined ? {} : { token }),
    includeUnconfirmed: true,
    includeAnonymous: false,
    includeDeleted: false,
  };
  let help = false;
  let json = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const nextValue = (): string => {
      const val = argv[i + 1];
      if (!val || val.startsWith("--")) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      return val;
    };

    switch (arg) {
      case "-h":
      case "--help":
        help = true;
        break;
      case "--json":
        json = true;
        break;
      case "--ref":
        options.ref = nextValue();
        break;
      case "--api-url":
        options.apiUrl = nextValue();
        break;
      case "--token":
        options.token = nextValue();
        break;
      case "--project-dir":
        options.projectDir = nextValue();
        break;
      case "--preflight-only":
        options.preflightOnly = true;
        break;
      case "--strict-preflight":
        options.strictPreflight = true;
        break;
      case "--provision":
        options.provision = true;
        break;
      case "--redirect-uri":
        for (const item of nextValue().split(",")) {
          const trimmed = item.trim();
          if (trimmed) redirectUris.push(trimmed);
        }
        break;
      case "--dry-run":
        options.executeOnline = false;
        break;
      case "--execute-online":
        options.executeOnline = true;
        break;
      case "--allow-unsupported-hashes":
        options.allowUnsupportedHashes = true;
        break;
      case "--include-unconfirmed":
        options.includeUnconfirmed = true;
        break;
      case "--no-include-unconfirmed":
        options.includeUnconfirmed = false;
        break;
      case "--include-anonymous":
        options.includeAnonymous = true;
        break;
      case "--include-deleted":
        options.includeDeleted = true;
        break;
      case "--project-url":
        options.projectUrl = nextValue();
        break;
      case "--verify-cutover":
        options.verifyCutover = true;
        break;
      default:
        throw new Error(`Unknown CLI option: ${arg}`);
    }
  }

  if (redirectUris.length > 0) {
    options.allowedRedirectUris = [...new Set(redirectUris)];
  }
  return { help, json, options };
}

const HELP_TEXT = `Zero-Fork FerrisKey (v0.10.2) Project OIDC 2.1 + PKCE Migration Tool

Usage:
  bun run migrate:ferriskey -- --ref <project_ref> [options]
  bun run migrate:ferriskey -- --preflight-only --project-dir <app_repo_dir>

Options:
  --ref <project_ref>          Target SupaCloud project reference (1:1 FerrisKey realm)
  --project-dir <dir>          Scan local frontend/app repo for retired GoTrue password calls
  --preflight-only             Run only local source compatibility scan without API calls
  --strict-preflight           Fail if any legacy GoTrue password/signup calls remain in source
  --api-url <url>              Management API base URL (default: $SUPACLOUD_API_URL or http://127.0.0.1:9090)
  --token <token>              Management API master token (default: $MASTER_TOKEN)
  --provision                  Live-provision FerrisKey realm, PKCE client, Aegis/Abyss & JWT_JWKS
  --redirect-uri <uri>         Allowed OIDC PKCE callback URI (repeatable or comma-separated)
  --dry-run                    Run read-only tenant auth.users migration audit (default)
  --execute-online             Execute online zero-reset bcrypt & UUID import after dry-run passes
  --allow-unsupported-hashes   Proceed even when non-bcrypt hashes exist in auth.users
  --no-include-unconfirmed     Skip unconfirmed email/phone accounts during migration
  --include-anonymous          Include anonymous accounts (skipped by default)
  --include-deleted            Include soft-deleted accounts (skipped by default)
  --project-url <url>          Project public data-plane URL for post-cutover verification
  --verify-cutover             Verify OIDC discovery, ES256 JWKS, and 410 UPGRADE_TO_OIDC_PKCE guard
  --json                       Print machine-readable JSON receipt
  -h, --help                   Show this help message
`;

if (import.meta.main) {
  const rawArgs = process.argv.slice(2);
  let parsed: ParsedMigrateCliArgs;
  try {
    parsed = parseMigrateFerrisKeyCliArgs(rawArgs);
  } catch (err) {
    console.error(
      `[migrate:ferriskey] ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(2);
  }
  if (parsed.help) {
    console.log(HELP_TEXT);
    process.exit(0);
  }
  try {
    const receipt = await runProjectFerrisKeyMigration(parsed.options);
    if (parsed.json) {
      console.log(JSON.stringify(receipt, null, 2));
    } else {
      console.log(
        `[migrate:ferriskey] mode=${receipt.mode} ref=${receipt.project_ref ?? "local"} ok=${receipt.ok} stages=${receipt.stages_completed.join(" -> ")}`,
      );
      if (receipt.source_preflight) {
        console.log(
          `  source_preflight: scanned=${receipt.source_preflight.scanned_files} warnings=${receipt.source_preflight.legacy_auth_warnings} blockers=${receipt.source_preflight.service_role_blockers}`,
        );
      }
      if (receipt.dry_run_summary) {
        const s = receipt.dry_run_summary;
        console.log(
          `  dry_run: total=${s.total_source_users} eligible=${s.eligible_users} bcrypt=${s.bcrypt_preserved_count} passwordless=${s.passwordless_count} unsupported=${s.unsupported_hash_count} sanitized_roles=${s.sanitized_colon_roles}`,
        );
      }
      if (receipt.online_import) {
        console.log(
          `  online_import: imported=${receipt.online_import.online_imported}`,
        );
      }
      if (receipt.cutover_verification) {
        console.log(
          `  cutover_verification: issuer=${receipt.cutover_verification.issuer} algs=${receipt.cutover_verification.signing_algorithms.join(",")} signup_guard=${receipt.cutover_verification.retired_signup_status}/${receipt.cutover_verification.retired_signup_code}`,
        );
      }
      if (receipt.blocked_reason) {
        console.error(`  blocked_reason: ${receipt.blocked_reason}`);
      }
    }
    process.exit(receipt.ok ? 0 : 1);
  } catch (err) {
    const safeErr = redactSensitiveText(
      err instanceof Error ? err.message : String(err),
      [parsed.options.token],
    );
    console.error(`[migrate:ferriskey] ERROR: ${safeErr}`);
    process.exit(1);
  }
}
