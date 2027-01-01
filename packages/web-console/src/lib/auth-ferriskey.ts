import { apiClient } from "./api";

export type DomesticAuthProtocol = "abyss_oidc_federation" | "rfc8693_token_exchange";

export type DomesticChannelAlias =
  | "wechat_open"
  | "wechat_mp"
  | "alipay"
  | "dingtalk"
  | "wecom"
  | "feishu"
  | "wechat_miniprogram"
  | "tencent_sms";

export interface FerrisKeyDomesticChannelStatus {
  alias: DomesticChannelAlias;
  studio_key: string;
  protocol: DomesticAuthProtocol;
  configured: boolean;
  enabled: boolean;
  client_id: string;
  endpoint: string;
  abyss_callback_path: string | null;
  settings_route: "providers" | "sms";
}

export interface FerrisKeyBlueprintClientSpec {
  client_id: string;
  name: string;
  client_type: string;
  public_client: boolean;
  direct_access_grants_enabled: boolean;
  service_accounts_enabled: boolean;
  redirect_uris: string[];
}

export interface FerrisKeyBlueprintSummary {
  realm_name: string;
  default_signing_algorithm: string;
  web_client: FerrisKeyBlueprintClientSpec;
  broker_client: FerrisKeyBlueprintClientSpec;
  aegis_rls_scope: {
    name: string;
    default_scope_type: string;
  };
  webhook: {
    name: string;
    endpoint: string;
    events: string[];
  };
}

export interface FerrisKeyStatusSnapshot {
  engine: "ferriskey";
  project_ref: string;
  realm: string;
  ferriskey_configured: boolean;
  issuer: string;
  oidc_discovery_url: string;
  jwks_url: string;
  webhook_endpoint: string;
  webhook_events: string[];
  projected_users_count: number;
  blueprint: FerrisKeyBlueprintSummary;
  domestic_channels: FerrisKeyDomesticChannelStatus[];
}

export interface ProvisionFerrisKeyInput {
  allowed_redirect_uris: string[];
  apply_live: boolean;
}

export interface ProvisionFerrisKeyResult {
  engine: "ferriskey";
  project_ref: string;
  blueprint: FerrisKeyBlueprintSummary;
  abyss_provider_count: number;
  applied_live: boolean;
}

export type MigratedPasswordStrategy =
  | "bcrypt_preserved_auto_argon2id"
  | "no_password_social_or_otp"
  | "unsupported_hash_reset_required";

export interface MigratedFerrisKeyUserPreview {
  id: string;
  username: string;
  email: string | null;
  email_verified: boolean;
  phone: string | null;
  phone_verified: boolean;
  enabled: boolean;
  password_strategy: MigratedPasswordStrategy;
  roles: string[];
}

export interface FerrisKeyMigrationSummary {
  total_source_users: number;
  migrated_users: number;
  skipped_deleted: number;
  skipped_anonymous: number;
  bcrypt_preserved_count: number;
  no_password_count: number;
  password_reset_required_count: number;
  sanitized_colon_roles: number;
}

export interface MigrateFerrisKeyInput {
  dry_run: boolean;
  execute_online: boolean;
  include_unconfirmed: boolean;
  include_deleted: boolean;
  include_anonymous: boolean;
}

export interface MigrateFerrisKeyResult {
  engine: "ferriskey";
  project_ref: string;
  target_realm: string;
  dry_run: boolean;
  summary: FerrisKeyMigrationSummary;
  bcrypt_csv_rows: number;
  online_imported: number;
  ferris_ctl_command: string[];
  users: MigratedFerrisKeyUserPreview[];
}

const DOMESTIC_ALIASES = new Set<string>([
  "wechat_open",
  "wechat_mp",
  "alipay",
  "dingtalk",
  "wecom",
  "feishu",
  "wechat_miniprogram",
  "tencent_sms",
]);

function isProjectRef(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid FerrisKey ${label}`);
  }
  return Object.fromEntries(Object.entries(value));
}

function reqString(record: Record<string, unknown>, key: string, label: string): string {
  const value = record[key];
  if (typeof value !== "string") throw new Error(`Invalid FerrisKey ${label}: ${key}`);
  return value;
}

function optNullableString(record: Record<string, unknown>, key: string, label: string): string | null {
  const value = record[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw new Error(`Invalid FerrisKey ${label}: ${key}`);
  return value;
}

function reqBool(record: Record<string, unknown>, key: string, label: string): boolean {
  const value = record[key];
  if (typeof value !== "boolean") throw new Error(`Invalid FerrisKey ${label}: ${key}`);
  return value;
}

function reqNonNegInt(record: Record<string, unknown>, key: string, label: string): number {
  const value = record[key];
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`Invalid FerrisKey ${label}: ${key}`);
  }
  return value;
}

function reqStringArray(record: Record<string, unknown>, key: string, label: string): string[] {
  const value = record[key];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error(`Invalid FerrisKey ${label}: ${key}`);
  }
  return value as string[];
}

function parseClientSpec(value: unknown, label: string): FerrisKeyBlueprintClientSpec {
  const rec = asRecord(value, label);
  const publicClient = reqBool(rec, "public_client", label);
  const clientType = rec["client_type"];
  const rawClientType = typeof clientType === "string"
    ? clientType
    : publicClient
      ? "public"
      : "confidential";
  return {
    client_id: reqString(rec, "client_id", label),
    name: reqString(rec, "name", label),
    client_type: rawClientType,
    public_client: publicClient,
    direct_access_grants_enabled: reqBool(rec, "direct_access_grants_enabled", label),
    service_accounts_enabled: reqBool(rec, "service_accounts_enabled", label),
    redirect_uris: reqStringArray(rec, "redirect_uris", label),
  };
}

export function parseFerrisKeyBlueprint(value: unknown): FerrisKeyBlueprintSummary {
  const rec = asRecord(value, "blueprint");
  // Supports both direct Rust `FerrisKeyProvisionBlueprint` serde wire format and normalized UI summary
  const rawRealm = rec["realm"];
  const rawSettings = rec["settings"];
  if (typeof rawRealm === "string" && rawSettings && typeof rawSettings === "object") {
    const settings = asRecord(rawSettings, "settings");
    const rawMappers = rec["aegis_protocol_mappers"];
    const mappers = Array.isArray(rawMappers) ? rawMappers : [];
    const realmName = reqString(rec, "realm", "blueprint");
    return {
      realm_name: realmName,
      default_signing_algorithm: reqString(settings, "default_signing_algorithm", "settings"),
      web_client: parseClientSpec(rec["public_web_client"], "public_web_client"),
      broker_client: parseClientSpec(rec["confidential_broker_client"], "confidential_broker_client"),
      aegis_rls_scope: {
        name: "supacloud-rls",
        default_scope_type: `DEFAULT (${mappers.length} mappers)`,
      },
      webhook: {
        name: `${realmName}-auth-users-projection`,
        endpoint: reqString(rec, "webhook_endpoint", "blueprint"),
        events: reqStringArray(rec, "webhook_events", "blueprint"),
      },
    };
  }
  const scope = asRecord(rec["aegis_rls_scope"], "aegis_rls_scope");
  const webhook = asRecord(rec["webhook"], "webhook");
  return {
    realm_name: reqString(rec, "realm_name", "blueprint"),
    default_signing_algorithm: reqString(rec, "default_signing_algorithm", "blueprint"),
    web_client: parseClientSpec(rec["web_client"], "web_client"),
    broker_client: parseClientSpec(rec["broker_client"], "broker_client"),
    aegis_rls_scope: {
      name: reqString(scope, "name", "aegis_rls_scope"),
      default_scope_type: reqString(scope, "default_scope_type", "aegis_rls_scope"),
    },
    webhook: {
      name: reqString(webhook, "name", "webhook"),
      endpoint: reqString(webhook, "endpoint", "webhook"),
      events: reqStringArray(webhook, "events", "webhook"),
    },
  };
}

function parseDomesticChannel(value: unknown): FerrisKeyDomesticChannelStatus {
  const rec = asRecord(value, "domestic_channel");
  const alias = reqString(rec, "alias", "domestic_channel");
  if (!DOMESTIC_ALIASES.has(alias)) {
    throw new Error(`Invalid FerrisKey domestic channel alias: ${alias}`);
  }
  const protocol = reqString(rec, "protocol", "domestic_channel");
  if (protocol !== "abyss_oidc_federation" && protocol !== "rfc8693_token_exchange") {
    throw new Error(`Invalid FerrisKey domestic channel protocol: ${protocol}`);
  }
  const route = reqString(rec, "settings_route", "domestic_channel");
  if (route !== "providers" && route !== "sms") {
    throw new Error(`Invalid FerrisKey domestic channel route: ${route}`);
  }
  return {
    alias: alias as DomesticChannelAlias,
    studio_key: reqString(rec, "studio_key", "domestic_channel"),
    protocol,
    configured: reqBool(rec, "configured", "domestic_channel"),
    enabled: reqBool(rec, "enabled", "domestic_channel"),
    client_id: reqString(rec, "client_id", "domestic_channel"),
    endpoint: reqString(rec, "endpoint", "domestic_channel"),
    abyss_callback_path: optNullableString(rec, "abyss_callback_path", "domestic_channel"),
    settings_route: route,
  };
}

export function parseFerrisKeyStatusSnapshot(
  value: unknown,
  expectedProjectRef: string,
): FerrisKeyStatusSnapshot {
  if (!isProjectRef(expectedProjectRef)) throw new Error("Invalid project reference");
  const rec = asRecord(value, "status");
  if (rec["engine"] !== "ferriskey" || rec["project_ref"] !== expectedProjectRef) {
    throw new Error("Invalid FerrisKey status identity");
  }
  const rawChannels = rec["domestic_channels"];
  if (!Array.isArray(rawChannels)) throw new Error("Invalid FerrisKey status: domestic_channels");
  return {
    engine: "ferriskey",
    project_ref: expectedProjectRef,
    realm: reqString(rec, "realm", "status"),
    ferriskey_configured: reqBool(rec, "ferriskey_configured", "status"),
    issuer: reqString(rec, "issuer", "status"),
    oidc_discovery_url: reqString(rec, "oidc_discovery_url", "status"),
    jwks_url: reqString(rec, "jwks_url", "status"),
    webhook_endpoint: reqString(rec, "webhook_endpoint", "status"),
    webhook_events: reqStringArray(rec, "webhook_events", "status"),
    projected_users_count: reqNonNegInt(rec, "projected_users_count", "status"),
    blueprint: parseFerrisKeyBlueprint(rec["blueprint"]),
    domestic_channels: rawChannels.map(parseDomesticChannel),
  };
}

export function parseProvisionFerrisKeyResult(
  value: unknown,
  expectedProjectRef: string,
  requestedLive: boolean,
): ProvisionFerrisKeyResult {
  if (!isProjectRef(expectedProjectRef)) throw new Error("Invalid project reference");
  const rec = asRecord(value, "provision");
  if (rec["engine"] !== "ferriskey" || rec["project_ref"] !== expectedProjectRef) {
    throw new Error("Invalid FerrisKey provision identity");
  }
  const providers = rec["abyss_domestic_oidc_providers"];
  if (!Array.isArray(providers)) throw new Error("Invalid FerrisKey provision providers");
  const liveReceipt = rec["live_receipt"];
  const appliedLive = requestedLive && liveReceipt !== null && liveReceipt !== undefined;
  return {
    engine: "ferriskey",
    project_ref: expectedProjectRef,
    blueprint: parseFerrisKeyBlueprint(rec["blueprint"]),
    abyss_provider_count: providers.length,
    applied_live: appliedLive,
  };
}

function parsePasswordDisposition(rawDisposition: unknown): MigratedPasswordStrategy | null {
  if (rawDisposition === "EmptyPasswordless") return "no_password_social_or_otp";
  if (rawDisposition && typeof rawDisposition === "object" && !Array.isArray(rawDisposition)) {
    const rec = Object.fromEntries(Object.entries(rawDisposition));
    if (rec["ValidBcrypt"] && typeof rec["ValidBcrypt"] === "object") {
      return "bcrypt_preserved_auto_argon2id";
    }
    if (rec["UnsupportedFormat"] && typeof rec["UnsupportedFormat"] === "object") {
      return "unsupported_hash_reset_required";
    }
  }
  return null;
}

function parseMigratedUserPreview(value: unknown): MigratedFerrisKeyUserPreview {
  const rec = asRecord(value, "migrated_user");
  const fromDisposition = parsePasswordDisposition(rec["password_disposition"]);
  const strategy = fromDisposition ?? reqString(rec, "password_strategy", "migrated_user");
  if (
    strategy !== "bcrypt_preserved_auto_argon2id"
    && strategy !== "no_password_social_or_otp"
    && strategy !== "unsupported_hash_reset_required"
  ) {
    throw new Error(`Invalid FerrisKey migration password strategy: ${strategy}`);
  }
  return {
    id: reqString(rec, "id", "migrated_user"),
    username: reqString(rec, "username", "migrated_user"),
    email: optNullableString(rec, "email", "migrated_user"),
    email_verified: reqBool(rec, "email_verified", "migrated_user"),
    phone: optNullableString(rec, "phone", "migrated_user"),
    phone_verified: reqBool(rec, "phone_verified", "migrated_user"),
    enabled: reqBool(rec, "enabled", "migrated_user"),
    password_strategy: strategy,
    roles: reqStringArray(rec, "roles", "migrated_user"),
  };
}

export function parseMigrateFerrisKeyResult(
  value: unknown,
  expectedProjectRef: string,
): MigrateFerrisKeyResult {
  if (!isProjectRef(expectedProjectRef)) throw new Error("Invalid project reference");
  const rec = asRecord(value, "migration");
  if (rec["engine"] !== "ferriskey" || rec["project_ref"] !== expectedProjectRef) {
    throw new Error("Invalid FerrisKey migration identity");
  }
  const summaryRec = asRecord(rec["summary"], "migration_summary");
  const usersRaw = rec["users"];
  if (!Array.isArray(usersRaw)) throw new Error("Invalid FerrisKey migration users");
  const migratedKey = "eligible_users" in summaryRec ? "eligible_users" : "migrated_users";
  const noPasswordKey = "passwordless_count" in summaryRec ? "passwordless_count" : "no_password_count";
  const resetKey = "unsupported_hash_count" in summaryRec
    ? "unsupported_hash_count"
    : "password_reset_required_count";
  return {
    engine: "ferriskey",
    project_ref: expectedProjectRef,
    target_realm: reqString(rec, "target_realm", "migration"),
    dry_run: reqBool(rec, "dry_run", "migration"),
    summary: {
      total_source_users: reqNonNegInt(summaryRec, "total_source_users", "migration_summary"),
      migrated_users: reqNonNegInt(summaryRec, migratedKey, "migration_summary"),
      skipped_deleted: reqNonNegInt(summaryRec, "skipped_deleted", "migration_summary"),
      skipped_anonymous: reqNonNegInt(summaryRec, "skipped_anonymous", "migration_summary"),
      bcrypt_preserved_count: reqNonNegInt(summaryRec, "bcrypt_preserved_count", "migration_summary"),
      no_password_count: reqNonNegInt(summaryRec, noPasswordKey, "migration_summary"),
      password_reset_required_count: reqNonNegInt(summaryRec, resetKey, "migration_summary"),
      sanitized_colon_roles: reqNonNegInt(summaryRec, "sanitized_colon_roles", "migration_summary"),
    },
    bcrypt_csv_rows: reqNonNegInt(rec, "bcrypt_csv_rows", "migration"),
    online_imported: reqNonNegInt(rec, "online_imported", "migration"),
    ferris_ctl_command: reqStringArray(rec, "ferris_ctl_command", "migration"),
    users: usersRaw.map(parseMigratedUserPreview),
  };
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  const payload: unknown = await response.json().catch(() => null);
  if (payload && typeof payload === "object" && !Array.isArray(payload)) {
    const rec = Object.fromEntries(Object.entries(payload));
    const message = rec["message"];
    if (typeof message === "string" && message.trim()) return message.trim();
  }
  return fallback;
}

export async function loadFerrisKeyStatus(
  projectRef: string,
  request: typeof apiClient = apiClient,
  signal?: AbortSignal,
): Promise<FerrisKeyStatusSnapshot> {
  if (!isProjectRef(projectRef)) throw new Error("Invalid project reference");
  signal?.throwIfAborted();
  const response = await request(
    `/v1/projects/${encodeURIComponent(projectRef)}/auth/ferriskey/status`,
    signal === undefined ? {} : { signal },
  );
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, "Failed to load FerrisKey status"));
  }
  return parseFerrisKeyStatusSnapshot(await response.json(), projectRef);
}

export async function provisionFerrisKeyRealm(
  projectRef: string,
  input: ProvisionFerrisKeyInput,
  request: typeof apiClient = apiClient,
  signal?: AbortSignal,
): Promise<ProvisionFerrisKeyResult> {
  if (!isProjectRef(projectRef)) throw new Error("Invalid project reference");
  signal?.throwIfAborted();
  const cleanedRedirects = input.allowed_redirect_uris
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const response = await request(
    `/v1/projects/${encodeURIComponent(projectRef)}/auth/ferriskey/provision`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        allowed_redirect_uris: cleanedRedirects,
        apply_live: Boolean(input.apply_live),
      }),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, "Failed to provision FerrisKey realm"));
  }
  return parseProvisionFerrisKeyResult(await response.json(), projectRef, Boolean(input.apply_live));
}

export async function migrateProjectToFerrisKey(
  projectRef: string,
  input: MigrateFerrisKeyInput,
  request: typeof apiClient = apiClient,
  signal?: AbortSignal,
): Promise<MigrateFerrisKeyResult> {
  if (!isProjectRef(projectRef)) throw new Error("Invalid project reference");
  signal?.throwIfAborted();
  const response = await request(
    `/v1/projects/${encodeURIComponent(projectRef)}/auth/migrate-ferriskey`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        dry_run: Boolean(input.dry_run),
        execute_online: Boolean(input.execute_online),
        include_unconfirmed: Boolean(input.include_unconfirmed),
        include_deleted: Boolean(input.include_deleted),
        include_anonymous: Boolean(input.include_anonymous),
      }),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, "Failed to run FerrisKey migration"));
  }
  return parseMigrateFerrisKeyResult(await response.json(), projectRef);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function setAuthUserSuspended(
  projectRef: string,
  userId: string,
  suspend: boolean,
  request: typeof apiClient = apiClient,
  signal?: AbortSignal,
): Promise<{ id: string; banned_until: string | null }> {
  if (!isProjectRef(projectRef)) throw new Error("Invalid project reference");
  if (!UUID_PATTERN.test(userId)) throw new Error("Invalid auth user UUID");
  signal?.throwIfAborted();
  const action = suspend ? "suspend" : "unsuspend";
  const endpoint = suspend
    ? `/v1/projects/${encodeURIComponent(projectRef)}/auth/users/${encodeURIComponent(userId)}/suspend`
    : `/v1/projects/${encodeURIComponent(projectRef)}/auth/users/${encodeURIComponent(userId)}/unsuspend`;
  const response = await request(endpoint, {
    method: "POST",
    ...(signal === undefined ? {} : { signal }),
  });
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, `Failed to ${action} user`));
  }
  const rec = asRecord(await response.json(), "user_suspend");
  return {
    id: reqString(rec, "id", "user_suspend"),
    banned_until: optNullableString(rec, "banned_until", "user_suspend"),
  };
}

export async function generateAuthUserActionLink(
  projectRef: string,
  userId: string,
  linkType: "magiclink" | "recovery",
  request: typeof apiClient = apiClient,
  signal?: AbortSignal,
): Promise<{ user_id: string; email: string; action_link: string }> {
  if (!isProjectRef(projectRef)) throw new Error("Invalid project reference");
  if (!UUID_PATTERN.test(userId)) throw new Error("Invalid auth user UUID");
  signal?.throwIfAborted();
  const response = await request(
    `/v1/projects/${encodeURIComponent(projectRef)}/auth/users/${encodeURIComponent(userId)}/action-link`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: linkType }),
      ...(signal === undefined ? {} : { signal }),
    },
  );
  if (!response.ok) {
    throw new Error(await readErrorMessage(response, "Failed to generate action link"));
  }
  const rec = asRecord(await response.json(), "action_link");
  const props = asRecord(rec["properties"], "action_link_properties");
  return {
    user_id: reqString(rec, "user_id", "action_link"),
    email: reqString(rec, "email", "action_link"),
    action_link: reqString(props, "action_link", "action_link_properties"),
  };
}

