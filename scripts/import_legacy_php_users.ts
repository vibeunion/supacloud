/**
 * Offline legacy PHP user export planner for SupaCloud FerrisKey OIDC migration.
 *
 * SupaCloud owns authentication through its FerrisKey OIDC 2.1 runtime. This script
 * never creates a parallel auth store, never calls a password endpoint, and never
 * accepts plaintext passwords. It turns a generic legacy PHP user export (CSV,
 * JSON, or JSONL) into artifacts consumed by the existing SupaCloud migration
 * surfaces:
 *
 *   - `migrate-ferriskey-request.json`: request body for
 *     `POST /v1/projects/{ref}/auth/migrate-ferriskey` (`source_users`)
 *   - `legacy-users.csv`: Supabase/GoTrue-compatible import CSV for
 *     `ferris-ctl import-supabase-users --realm <ref> --input <csv>`
 *   - `id-map.csv`: legacy ID -> SupaCloud user UUID mapping for foreign-key/RLS work
 *   - `report.json`: redacted audit summary (no password hashes)
 *
 * Password hashes are validated against FerrisKey's exact bcrypt import contract:
 * `$2a$` / `$2b$` / `$2y$`, cost `04..=14`, 60 characters total. PHP's default
 * `password_hash()` output (`$2y$`) is accepted as-is. Unsupported formats are
 * reported for password reset and are never written to artifact files.
 *
 * Usage:
 *   bun --no-env-file scripts/import_legacy_php_users.ts \
 *     --input legacy-users.csv --output-dir ./legacy-import-out
 */

import { createHash } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";

export const DEFAULT_LEGACY_PHP_NAMESPACE =
  "6ba7b810-9dad-11d1-80b4-00c04fd430c8";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BCRYPT_PATTERN = /^\$2[aby]\$(\d{2})\$[./A-Za-z0-9]{53}$/;

export type InputFormat = "csv" | "json" | "jsonl";
export type IssueSeverity = "error" | "warning";

export interface ImportIssue {
  row: number;
  legacy_id: string | null;
  code: string;
  severity: IssueSeverity;
  message: string;
}

export interface PasswordHashClassification {
  kind: "valid_bcrypt" | "passwordless" | "unsupported";
  variant?: string;
  cost?: number;
  reason?: string;
}

export interface LegacyPhpUserRecord {
  row: number;
  legacy_id: string | null;
  supacloud_user_id: string;
  email: string | null;
  email_confirmed: boolean;
  phone: string | null;
  phone_confirmed: boolean;
  encrypted_password: string | null;
  password_reset_required: boolean;
  roles: string[];
  sanitized_colon_roles: number;
  banned: boolean;
  created_at: string;
  raw_user_meta_data: Record<string, unknown>;
  raw_app_meta_data: Record<string, unknown>;
}

export interface LegacyPhpImportSummary {
  total_rows: number;
  eligible_users: number;
  bcrypt_hashes: number;
  passwordless_users: number;
  unsupported_hash_users: number;
  reset_required_users: number;
  skipped_deleted: number;
  skipped_anonymous: number;
  invalid_rows: number;
  duplicate_rows: number;
  sanitized_colon_roles: number;
}

export interface LegacyPhpImportOptions {
  inputFile: string;
  outputDir: string;
  sourceName?: string;
  namespace?: string;
  allowUnsupportedHashes?: boolean;
  strict?: boolean;
}

export interface LegacyPhpImportReport {
  ok: boolean;
  generated_at: string;
  input_file: string;
  input_format: InputFormat;
  source_name: string;
  namespace: string;
  strict: boolean;
  allow_unsupported_hashes: boolean;
  output_dir: string;
  summary: LegacyPhpImportSummary;
  issues: ImportIssue[];
  blockers: number;
  written_files: string[];
  planned_files: Record<"users_csv" | "request_json" | "id_map_csv" | "report_json", string>;
}

export interface LegacyPhpImportResult {
  ok: boolean;
  report: LegacyPhpImportReport;
}

interface PlannedBlock {
  users: LegacyPhpUserRecord[];
  issues: ImportIssue[];
  summary: LegacyPhpImportSummary;
  requestBody: { source_users: Record<string, unknown>[] };
  idMapCsv: string;
  usersCsv: string;
}

type NormalizedRecord = Record<string, unknown>;

interface ParsedInput {
  format: InputFormat;
  records: Array<{ row: number; values: NormalizedRecord }>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeKey(key: string): string {
  return key
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function pick(record: NormalizedRecord, aliases: readonly string[]): unknown {
  for (const alias of aliases) {
    if (Object.prototype.hasOwnProperty.call(record, alias)) {
      return record[alias];
    }
  }
  return undefined;
}

function toOptionalString(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }
  if (typeof value === "number" || typeof value === "bigint") {
    return String(value);
  }
  return null;
}

function toBoolean(value: unknown, fallback = false): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["true", "1", "yes", "y", "t", "on"].includes(normalized)) {
      return true;
    }
    if (["false", "0", "no", "n", "f", "off", ""].includes(normalized)) {
      return false;
    }
    if (!Number.isNaN(Date.parse(value.trim()))) return true;
  }
  return fallback;
}

function normalizeEmail(value: unknown): string | null {
  return toOptionalString(value)?.toLowerCase() ?? null;
}

function normalizePhone(value: unknown): string | null {
  return toOptionalString(value);
}

function parseMetadata(
  value: unknown,
  row: number,
  field: string,
  legacyId: string | null,
  issues: ImportIssue[],
): Record<string, unknown> {
  if (value === undefined || value === null || value === "") return {};
  if (isPlainObject(value)) return { ...value };
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (isPlainObject(parsed)) return { ...parsed };
    } catch {
      issues.push({
        row,
        legacy_id: legacyId,
        code: "invalid_metadata_json",
        severity: "warning",
        message: `${field} is not a valid JSON object and was ignored`,
      });
      return {};
    }
  }
  issues.push({
    row,
    legacy_id: legacyId,
    code: "invalid_metadata_type",
    severity: "warning",
    message: `${field} is not a JSON object and was ignored`,
  });
  return {};
}

function parseRoles(
  value: unknown,
): { roles: string[]; sanitizedColonRoles: number } {
  const rawValues: string[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      const text = toOptionalString(item);
      if (text) rawValues.push(text);
    }
  } else {
    const text = toOptionalString(value);
    if (text) rawValues.push(...text.split(/[\s,;|]+/u));
  }

  const roles = ["authenticated"];
  let sanitizedColonRoles = 0;
  for (const raw of rawValues) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.includes(":")) sanitizedColonRoles += 1;
    const sanitized = trimmed.replaceAll(":", "_");
    if (!roles.includes(sanitized)) roles.push(sanitized);
  }
  return { roles, sanitizedColonRoles };
}

function normalizeCreatedAt(
  value: unknown,
  row: number,
  legacyId: string | null,
  issues: ImportIssue[],
): string {
  const now = new Date().toISOString();
  if (value === undefined || value === null || value === "") return now;

  let candidate: Date | null = null;
  if (typeof value === "number" && Number.isFinite(value)) {
    candidate = new Date(value > 1_000_000_000_000 ? value : value * 1000);
  } else if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^\d+$/u.test(trimmed)) {
      const numeric = Number(trimmed);
      candidate = new Date(
        numeric > 1_000_000_000_000 ? numeric : numeric * 1000,
      );
    } else {
      candidate = new Date(trimmed);
    }
  }
  if (candidate && !Number.isNaN(candidate.getTime())) {
    return candidate.toISOString();
  }
  issues.push({
    row,
    legacy_id: legacyId,
    code: "invalid_created_at",
    severity: "warning",
    message: "created_at could not be parsed; generation timestamp used",
  });
  return now;
}

function parseMetadataField(
  value: unknown,
  row: number,
  field: string,
  legacyId: string | null,
  issues: ImportIssue[],
): Record<string, unknown> {
  return parseMetadata(value, row, field, legacyId, issues);
}

function csvEscape(value: string): string {
  if (/[",\r\n]/u.test(value) || /^\s|\s$/u.test(value)) {
    return `"${value.replaceAll('"', '""')}"`;
  }
  return value;
}

export function classifyPhpPasswordHash(
  rawHash: unknown,
): PasswordHashClassification {
  const hash = toOptionalString(rawHash);
  if (!hash) return { kind: "passwordless" };
  if (hash.startsWith("$argon2")) {
    return {
      kind: "unsupported",
      reason: "Argon2 hash is not accepted by FerrisKey's bcrypt importer; reset required",
    };
  }
  if (hash.startsWith("$P$") || hash.startsWith("$H$")) {
    return {
      kind: "unsupported",
      reason: "PHPass/WordPress hash is not accepted by FerrisKey; reset required",
    };
  }
  if (hash.length !== 60) {
    return {
      kind: "unsupported",
      reason: `expected 60-character bcrypt hash, got ${hash.length} characters`,
    };
  }
  const match = BCRYPT_PATTERN.exec(hash);
  if (!match) {
    return {
      kind: "unsupported",
      reason: "invalid bcrypt Modular Crypt Format or unsupported prefix",
    };
  }
  const costText = match[1];
  if (!costText) {
    return {
      kind: "unsupported",
      reason: "bcrypt cost field is missing",
    };
  }
  const cost = Number(costText);
  if (!Number.isInteger(cost) || cost < 4 || cost > 14) {
    return {
      kind: "unsupported",
      reason: `bcrypt cost ${costText} outside FerrisKey supported range 04..=14`,
    };
  }
  return { kind: "valid_bcrypt", variant: hash.slice(1, 3), cost };
}

function uuidToBytes(uuid: string): Buffer {
  if (!UUID_PATTERN.test(uuid)) {
    throw new Error(`Invalid UUID namespace: ${uuid}`);
  }
  const hex = uuid.replaceAll("-", "");
  return Buffer.from(hex, "hex");
}

/** RFC 4122 UUIDv5 (SHA-1) for deterministic legacy-ID -> SupaCloud user UUID mapping. */
export function uuidv5(
  name: string,
  namespace: string = DEFAULT_LEGACY_PHP_NAMESPACE,
): string {
  const namespaceBytes = uuidToBytes(namespace);
  const hash = createHash("sha1")
    .update(Buffer.concat([namespaceBytes, Buffer.from(name, "utf8")]))
    .digest();
  const bytes = Buffer.from(hash.subarray(0, 16));
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

export function parseCsv(
  input: string,
): Array<Record<string, string>> {
  const text = input.replace(/^\uFEFF/u, "");
  const records: string[][] = [];
  let record: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const char = text.charAt(i);
    if (inQuotes) {
      if (char === '"') {
        if (text.charAt(i + 1) === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      record.push(field);
      field = "";
    } else if (char === "\n" || char === "\r") {
      if (char === "\r" && text.charAt(i + 1) === "\n") i += 1;
      record.push(field);
      field = "";
      if (record.some((value) => value.length > 0)) records.push(record);
      record = [];
    } else {
      field += char;
    }
  }
  if (inQuotes) throw new Error("Invalid CSV: unterminated quoted field");
  if (field.length > 0 || record.length > 0) {
    record.push(field);
    if (record.some((value) => value.length > 0)) records.push(record);
  }
  if (records.length === 0) throw new Error("Input CSV is empty");

  const rawHeaders = records[0];
  if (!rawHeaders) throw new Error("Input CSV is empty");
  const headers = rawHeaders.map(normalizeKey);
  if (headers.some((header) => header.length === 0)) {
    throw new Error("CSV header contains an empty column name");
  }
  if (new Set(headers).size !== headers.length) {
    throw new Error("CSV header contains duplicate column names");
  }

  return records.slice(1).map((values) => {
    const row: Record<string, string> = {};
    headers.forEach((header, index) => {
      row[header] = values[index] ?? "";
    });
    return row;
  });
}

function normalizeJsonRecord(value: unknown): NormalizedRecord {
  if (!isPlainObject(value)) {
    throw new Error("Each JSONL user record must be a JSON object");
  }
  const normalized: NormalizedRecord = {};
  for (const [key, val] of Object.entries(value)) {
    normalized[normalizeKey(key)] = val;
  }
  return normalized;
}

export function detectInputFormat(
  filename: string,
  rawInput: string,
): InputFormat {
  const extension = extname(filename).toLowerCase();
  if (extension === ".csv") return "csv";
  if (extension === ".jsonl" || extension === ".ndjson") return "jsonl";
  if (extension === ".json") return "json";
  const first = rawInput.trimStart()[0];
  if (first === "[" || first === "{") return "json";
  return "csv";
}

export function parseLegacyInput(
  filename: string,
  rawInput: string,
): ParsedInput {
  const format = detectInputFormat(filename, rawInput);
  if (format === "csv") {
    const rows = parseCsv(rawInput);
    return {
      format,
      records: rows.map((values, index) => ({
        row: index + 2,
        values,
      })),
    };
  }
  if (format === "jsonl") {
    const lines = rawInput.split(/\r?\n/u);
    const records: Array<{ row: number; values: NormalizedRecord }> = [];
    lines.forEach((line, index) => {
      if (!line.trim()) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (error) {
        throw new Error(
          `Invalid JSONL at line ${index + 1}: ${(error as Error).message}`,
        );
      }
      records.push({ row: index + 1, values: normalizeJsonRecord(parsed) });
    });
    return { format, records };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawInput);
  } catch (error) {
    throw new Error(`Invalid JSON input: ${(error as Error).message}`);
  }
  let users: unknown[];
  if (Array.isArray(parsed)) {
    users = parsed;
  } else if (isPlainObject(parsed) && Array.isArray(parsed["users"])) {
    users = parsed["users"];
  } else {
    throw new Error("JSON input must be an array of users or { users: [...] }");
  }
  return {
    format,
    records: users.map((user, index) => ({
      row: index + 1,
      values: normalizeJsonRecord(user),
    })),
  };
}

function stripUndefined(
  record: Record<string, unknown>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(record).filter(([, value]) => value !== undefined),
  );
}

export function planLegacyPhpUsers(
  parsed: ParsedInput,
  options: {
    sourceName: string;
    namespace: string;
    allowUnsupportedHashes: boolean;
  },
): PlannedBlock {
  const issues: ImportIssue[] = [];
  const users: LegacyPhpUserRecord[] = [];
  const seenIds = new Map<string, number>();
  const seenEmails = new Map<string, number>();
  const seenPhones = new Map<string, number>();
  const summary: LegacyPhpImportSummary = {
    total_rows: parsed.records.length,
    eligible_users: 0,
    bcrypt_hashes: 0,
    passwordless_users: 0,
    unsupported_hash_users: 0,
    reset_required_users: 0,
    skipped_deleted: 0,
    skipped_anonymous: 0,
    invalid_rows: 0,
    duplicate_rows: 0,
    sanitized_colon_roles: 0,
  };

  for (const { row, values } of parsed.records) {
    const legacyId = toOptionalString(
      pick(values, ["legacy_id", "id", "user_id", "uid"]),
    );
    const email = normalizeEmail(pick(values, ["email", "user_email", "mail"]));
    const phone = normalizePhone(
      pick(values, ["phone", "mobile", "phone_number", "tel"]),
    );

    if (toBoolean(pick(values, ["deleted", "is_deleted"]))) {
      summary.skipped_deleted += 1;
      continue;
    }
    if (toBoolean(pick(values, ["is_anonymous", "anonymous"]))) {
      summary.skipped_anonymous += 1;
      continue;
    }

    if (!legacyId && !email && !phone) {
      issues.push({
        row,
        legacy_id: null,
        code: "missing_identity",
        severity: "error",
        message: "row has no legacy id, email, or phone",
      });
      summary.invalid_rows += 1;
      continue;
    }

    let userId: string;
    if (legacyId && UUID_PATTERN.test(legacyId)) {
      userId = legacyId.toLowerCase();
    } else if (legacyId) {
      userId = uuidv5(
        `${options.sourceName}:legacy:${legacyId}`,
        options.namespace,
      );
    } else if (email) {
      userId = uuidv5(`${options.sourceName}:email:${email}`, options.namespace);
    } else {
      userId = uuidv5(
        `${options.sourceName}:phone:${phone ?? ""}`,
        options.namespace,
      );
    }

    let duplicate = false;
    if (seenIds.has(userId)) {
      issues.push({
        row,
        legacy_id: legacyId,
        code: "duplicate_user_id",
        severity: "error",
        message: `duplicate SupaCloud user UUID (first seen at row ${seenIds.get(userId)})`,
      });
      duplicate = true;
    }
    if (email && seenEmails.has(email)) {
      issues.push({
        row,
        legacy_id: legacyId,
        code: "duplicate_email",
        severity: "error",
        message: `duplicate email (first seen at row ${seenEmails.get(email)})`,
      });
      duplicate = true;
    }
    if (phone && seenPhones.has(phone)) {
      issues.push({
        row,
        legacy_id: legacyId,
        code: "duplicate_phone",
        severity: "error",
        message: `duplicate phone (first seen at row ${seenPhones.get(phone)})`,
      });
      duplicate = true;
    }
    if (duplicate) {
      summary.duplicate_rows += 1;
      continue;
    }

    const plaintextPassword = toOptionalString(pick(values, ["password"]));
    let passwordHash: string | null = null;
    let hashDisposition = classifyPhpPasswordHash(
      pick(values, [
        "password_hash",
        "encrypted_password",
        "user_pass",
        "password_digest",
        "legacy_password_hash",
      ]),
    );

    if (plaintextPassword) {
      hashDisposition = { kind: "passwordless" };
      issues.push({
        row,
        legacy_id: legacyId,
        code: "plaintext_password_not_allowed",
        severity: "error",
        message:
          "plaintext password field was ignored; export password_hash/user_pass instead",
      });
      summary.reset_required_users += 1;
    } else if (hashDisposition.kind === "valid_bcrypt") {
      passwordHash =
        toOptionalString(
          pick(values, [
            "password_hash",
            "encrypted_password",
            "user_pass",
            "password_digest",
            "legacy_password_hash",
          ]),
        ) ?? null;
      summary.bcrypt_hashes += 1;
    } else if (hashDisposition.kind === "passwordless") {
      summary.passwordless_users += 1;
    } else {
      summary.unsupported_hash_users += 1;
      summary.reset_required_users += 1;
      issues.push({
        row,
        legacy_id: legacyId,
        code: "unsupported_password_hash",
        severity: options.allowUnsupportedHashes ? "warning" : "error",
        message: `${hashDisposition.reason ?? "unsupported password hash"}; user must reset password`,
      });
    }

    const emailConfirmedRaw = pick(values, [
      "email_verified",
      "email_confirmed",
      "email_verified_at",
      "email_confirmed_at",
    ]);
    const phoneConfirmedRaw = pick(values, [
      "phone_verified",
      "phone_confirmed",
      "phone_verified_at",
      "phone_confirmed_at",
    ]);
    const banned = toBoolean(pick(values, ["banned", "is_banned"]));

    const userMetadata = parseMetadataField(
      pick(values, ["user_metadata", "metadata", "raw_user_meta_data"]),
      row,
      "user_metadata",
      legacyId,
      issues,
    );
    const appMetadata = parseMetadataField(
      pick(values, ["app_metadata", "raw_app_meta_data"]),
      row,
      "app_metadata",
      legacyId,
      issues,
    );
    const { roles, sanitizedColonRoles } = parseRoles(
      pick(values, ["roles", "role", "user_roles", "user_role"]),
    );
    summary.sanitized_colon_roles += sanitizedColonRoles;
    const createdAt = normalizeCreatedAt(
      pick(values, ["created_at", "createdat", "registered_at"]),
      row,
      legacyId,
      issues,
    );

    const resetRequired =
      plaintextPassword !== null ||
      hashDisposition.kind === "unsupported";
    const primaryRole =
      roles.find((role) => role !== "authenticated") ?? "authenticated";
    const mergedUserMetadata: Record<string, unknown> = {
      ...userMetadata,
      legacy_source: options.sourceName,
    };
    if (legacyId) mergedUserMetadata["legacy_id"] = legacyId;

    const mergedAppMetadata: Record<string, unknown> = {
      ...appMetadata,
      provider: "legacy-php",
      providers: ["legacy-php"],
      role: primaryRole,
      roles,
    };
    if (resetRequired) {
      mergedAppMetadata["password_reset_required"] = true;
    }

    const planned: LegacyPhpUserRecord = {
      row,
      legacy_id: legacyId,
      supacloud_user_id: userId,
      email,
      email_confirmed: toBoolean(emailConfirmedRaw, false),
      phone,
      phone_confirmed: toBoolean(phoneConfirmedRaw, false),
      encrypted_password: passwordHash,
      password_reset_required: resetRequired,
      roles,
      sanitized_colon_roles: sanitizedColonRoles,
      banned,
      created_at: createdAt,
      raw_user_meta_data: stripUndefined(mergedUserMetadata),
      raw_app_meta_data: stripUndefined(mergedAppMetadata),
    };
    users.push(planned);
    seenIds.set(userId, row);
    if (email) seenEmails.set(email, row);
    if (phone) seenPhones.set(phone, row);
    summary.eligible_users += 1;
  }

  const idMapRows = [
    "legacy_id,supacloud_user_id,email,phone",
    ...users.map((user) =>
      [
        csvEscape(user.legacy_id ?? ""),
        csvEscape(user.supacloud_user_id),
        csvEscape(user.email ?? ""),
        csvEscape(user.phone ?? ""),
      ].join(","),
    ),
  ].join("\n");

  const usersCsvRows = [
    "id,email,encrypted_password,email_verified,created_at",
    ...users.map((user) =>
      [
        csvEscape(user.supacloud_user_id),
        csvEscape(user.email ?? ""),
        csvEscape(user.encrypted_password ?? ""),
        user.email_confirmed ? "true" : "false",
        csvEscape(user.created_at),
      ].join(","),
    ),
  ].join("\n");

  const sourceUsers = users.map((user) => ({
    id: user.supacloud_user_id,
    email: user.email,
    email_confirmed: user.email_confirmed,
    phone: user.phone,
    phone_confirmed: user.phone_confirmed,
    encrypted_password: user.encrypted_password,
    raw_user_meta_data: user.raw_user_meta_data,
    raw_app_meta_data: user.raw_app_meta_data,
    is_anonymous: false,
    deleted: false,
    banned: user.banned,
  }));

  return {
    users,
    issues,
    summary,
    requestBody: { source_users: sourceUsers },
    idMapCsv: `${idMapRows}\n`,
    usersCsv: `${usersCsvRows}\n`,
  };
}

async function writePrivateFile(filePath: string, content: string): Promise<void> {
  await writeFile(filePath, content, { encoding: "utf8", mode: 0o600 });
  await chmod(filePath, 0o600);
}

export async function runLegacyPhpUserImport(
  options: LegacyPhpImportOptions,
): Promise<LegacyPhpImportResult> {
  const sourceName = options.sourceName?.trim() || "legacy-php";
  const namespace = options.namespace?.trim() || DEFAULT_LEGACY_PHP_NAMESPACE;
  uuidToBytes(namespace);
  const inputPath = resolve(options.inputFile);
  const outputDir = resolve(options.outputDir);
  const rawInput = await readFile(inputPath, "utf8");
  const parsed = parseLegacyInput(inputPath, rawInput);
  const planned = planLegacyPhpUsers(parsed, {
    sourceName,
    namespace,
    allowUnsupportedHashes: options.allowUnsupportedHashes === true,
  });

  const strict = options.strict === true;
  const blockers = planned.issues.filter(
    (issue) => issue.severity === "error" || (strict && issue.severity === "warning"),
  ).length;

  const plannedFiles = {
    users_csv: join(outputDir, "legacy-users.csv"),
    request_json: join(outputDir, "migrate-ferriskey-request.json"),
    id_map_csv: join(outputDir, "id-map.csv"),
    report_json: join(outputDir, "report.json"),
  };

  const report: LegacyPhpImportReport = {
    ok: blockers === 0,
    generated_at: new Date().toISOString(),
    input_file: basename(inputPath),
    input_format: parsed.format,
    source_name: sourceName,
    namespace,
    strict,
    allow_unsupported_hashes: options.allowUnsupportedHashes === true,
    output_dir: outputDir,
    summary: planned.summary,
    issues: planned.issues,
    blockers,
    written_files: [],
    planned_files: plannedFiles,
  };

  await mkdir(outputDir, { recursive: true, mode: 0o700 });
  if (blockers > 0) {
    report.written_files = [plannedFiles.report_json];
    await writePrivateFile(
      plannedFiles.report_json,
      `${JSON.stringify(report, null, 2)}\n`,
    );
    return { ok: false, report };
  }

  report.written_files = [
    plannedFiles.users_csv,
    plannedFiles.request_json,
    plannedFiles.id_map_csv,
    plannedFiles.report_json,
  ];
  await writePrivateFile(plannedFiles.users_csv, planned.usersCsv);
  await writePrivateFile(
    plannedFiles.request_json,
    `${JSON.stringify(planned.requestBody, null, 2)}\n`,
  );
  await writePrivateFile(plannedFiles.id_map_csv, planned.idMapCsv);
  await writePrivateFile(
    plannedFiles.report_json,
    `${JSON.stringify(report, null, 2)}\n`,
  );
  return { ok: true, report };
}

export interface ParsedLegacyPhpCliArgs {
  help: boolean;
  inputFile?: string;
  outputDir?: string;
  sourceName: string;
  namespace: string;
  allowUnsupportedHashes: boolean;
  strict: boolean;
}

export function parseLegacyPhpCliArgs(
  argv: readonly string[],
): ParsedLegacyPhpCliArgs {
  const parsed: ParsedLegacyPhpCliArgs = {
    help: false,
    sourceName: "legacy-php",
    namespace: DEFAULT_LEGACY_PHP_NAMESPACE,
    allowUnsupportedHashes: false,
    strict: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--help" || arg === "-h") {
      parsed.help = true;
      continue;
    }
    if (arg === "--allow-unsupported-hashes") {
      parsed.allowUnsupportedHashes = true;
      continue;
    }
    if (arg === "--strict") {
      parsed.strict = true;
      continue;
    }
    const next = argv[i + 1];
    const requireValue = (): string => {
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Missing value for ${arg}`);
      }
      i += 1;
      return next;
    };
    if (arg === "--input") {
      parsed.inputFile = requireValue();
    } else if (arg === "--output-dir") {
      parsed.outputDir = requireValue();
    } else if (arg === "--source-name") {
      parsed.sourceName = requireValue();
    } else if (arg === "--namespace") {
      parsed.namespace = requireValue();
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  if (!parsed.help && !parsed.inputFile) {
    throw new Error("--input <path> is required");
  }
  if (!parsed.help && !parsed.outputDir) {
    throw new Error("--output-dir <path> is required");
  }
  return parsed;
}

export function usage(): string {
  return [
    "Usage:",
    "  bun --no-env-file scripts/import_legacy_php_users.ts \\",
    "    --input <legacy-users.csv|json|jsonl> --output-dir <dir> [options]",
    "",
    "Options:",
    "  --source-name <name>          Namespace label and metadata source (default: legacy-php)",
    `  --namespace <uuid>            UUIDv5 namespace (default: ${DEFAULT_LEGACY_PHP_NAMESPACE})`,
    "  --allow-unsupported-hashes    Allow rows requiring password reset (default: blocked)",
    "  --strict                      Treat warnings as blockers",
    "  --help, -h                    Show this help",
    "",
    "Input fields: legacy_id/id, email, phone, password_hash/encrypted_password/user_pass,",
    "email_verified, phone_verified, roles, created_at, user_metadata, app_metadata.",
    "Plaintext `password` fields are rejected and never exported.",
  ].join("\n");
}

export async function main(argv: readonly string[]): Promise<number> {
  let parsedArgs: ParsedLegacyPhpCliArgs;
  try {
    parsedArgs = parseLegacyPhpCliArgs(argv);
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    console.error(usage());
    return 2;
  }
  if (parsedArgs.help) {
    console.log(usage());
    return 0;
  }
  if (!parsedArgs.inputFile || !parsedArgs.outputDir) {
    console.error("Error: --input and --output-dir are required");
    return 2;
  }

  let result: LegacyPhpImportResult;
  try {
    result = await runLegacyPhpUserImport({
      inputFile: parsedArgs.inputFile,
      outputDir: parsedArgs.outputDir,
      sourceName: parsedArgs.sourceName,
      namespace: parsedArgs.namespace,
      allowUnsupportedHashes: parsedArgs.allowUnsupportedHashes,
      strict: parsedArgs.strict,
    });
  } catch (error) {
    console.error(`Error: ${(error as Error).message}`);
    return 1;
  }
  const { report } = result;
  console.log(
    `Legacy PHP export: rows=${report.summary.total_rows} eligible=${report.summary.eligible_users} ` +
      `bcrypt=${report.summary.bcrypt_hashes} passwordless=${report.summary.passwordless_users} ` +
      `unsupported=${report.summary.unsupported_hash_users} reset_required=${report.summary.reset_required_users} ` +
      `blockers=${report.blockers}`,
  );
  if (report.issues.length > 0) {
    for (const issue of report.issues.slice(0, 20)) {
      console.log(
        `[${issue.severity}] row=${issue.row} ${issue.code}: ${issue.message}`,
      );
    }
    if (report.issues.length > 20) {
      console.log(`... ${report.issues.length - 20} more issue(s) in report.json`);
    }
  }
  if (!result.ok) {
    console.error(
      "Import planning blocked; only report.json was written. Resolve errors or pass --allow-unsupported-hashes when reset-required users are acceptable.",
    );
    return 1;
  }
  for (const file of report.written_files) console.log(`wrote ${file}`);
  return 0;
}

if (import.meta.main) {
  const exitCode = await main(process.argv.slice(2));
  if (exitCode !== 0) process.exit(exitCode);
}
