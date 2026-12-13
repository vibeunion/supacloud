export const SENSITIVE_PLATFORM_SETTING_KEYS = [
  "ai_api_key",
  "llm_api_key",
  "gotrue_smtp_pass",
  "mqtt_broker_password",
] as const;

/**
 * Bootstrap trust anchors that MUST remain in local root-owned
 * `/etc/supabase/management-api.env` (0600) and are never mutable via HTTP
 * `/v1/platform/settings` to prevent self-lockout or root-key exfiltration.
 */
export const ROOT_TRUST_ANCHOR_SETTING_KEYS = [
  "database_url",
  "pg_password",
  "pgpassword",
  "master_token",
  "secrets_encryption_key",
  "legacy_secrets_encryption_key",
  "supaoauth_bff_signing_secret",
  "jwt_secret",
  "supacloud_jwt_secret",
  "edge_runtime_master_key",
  "supacloud_platform_capability_secret",
  "platform_capability_secret",
  "supacloud_kms_provider",
  "supacloud_kms_endpoint",
  "supacloud_kms_token",
  "supacloud_kms_key_id",
  "supacloud_kms_allow_private",
] as const;

const ROOT_TRUST_ANCHOR_SET = new Set<string>(ROOT_TRUST_ANCHOR_SETTING_KEYS);

export class RootTrustAnchorImmutableError extends Error {
  readonly code = "ROOT_TRUST_ANCHOR_IMMUTABLE";
  readonly settingKey: string;

  constructor(key: string) {
    super(
      `Root trust anchor '${key}' cannot be modified over HTTP; manage it out-of-band in /etc/supabase/management-api.env (0600)`,
    );
    this.name = "RootTrustAnchorImmutableError";
    this.settingKey = key;
  }
}

export function isSensitivePlatformSetting(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  return (SENSITIVE_PLATFORM_SETTING_KEYS as readonly string[]).includes(normalized);
}

export function isRootTrustAnchorPlatformKey(key: string): boolean {
  const normalized = key.trim().toLowerCase();
  return ROOT_TRUST_ANCHOR_SET.has(normalized);
}

export function isMaskedPlatformSecret(value: string): boolean {
  return value === "********";
}
