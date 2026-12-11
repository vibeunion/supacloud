import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { SQL } from "bun";
import { sql, type Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { distributedLockService } from "./distributed-lock.service";
import { egressProxyService, EgressPolicyError } from "./egress-proxy.service";
import { kmsService } from "./kms.service";
import { AppError, NotFoundError, ValidationError } from "../utils/errors";
import { validateOutboundHttpUrl } from "../utils/outbound-http";

export const BUILTIN_OAUTH_PROVIDERS = {
  github: {
    authorize_url: "https://github.com/login/oauth/authorize",
    token_url: "https://github.com/login/oauth/access_token",
    default_scopes: ["read:user", "user:email"],
    supports_pkce: false,
  },
  google: {
    authorize_url: "https://accounts.google.com/o/oauth2/v2/auth",
    token_url: "https://oauth2.googleapis.com/token",
    default_scopes: ["openid", "email", "profile"],
    supports_pkce: true,
  },
  slack: {
    authorize_url: "https://slack.com/oauth/v2/authorize",
    token_url: "https://slack.com/api/oauth.v2.access",
    default_scopes: ["users:read"],
    supports_pkce: false,
  },
  notion: {
    authorize_url: "https://api.notion.com/v1/oauth/authorize",
    token_url: "https://api.notion.com/v1/oauth/token",
    default_scopes: [],
    supports_pkce: false,
  },
  linear: {
    authorize_url: "https://linear.app/oauth/authorize",
    token_url: "https://api.linear.app/oauth/token",
    default_scopes: ["read"],
    supports_pkce: true,
  },
  feishu: {
    authorize_url: "https://open.feishu.cn/open-apis/authen/v1/authorize",
    token_url: "https://open.feishu.cn/open-apis/authen/v2/oauth/token",
    default_scopes: [],
    supports_pkce: true,
  },
  dingtalk: {
    authorize_url: "https://login.dingtalk.com/oauth2/auth",
    token_url: "https://api.dingtalk.com/v1.0/oauth2/userAccessToken",
    default_scopes: ["openid"],
    supports_pkce: false,
  },
  stripe_connect: {
    authorize_url: "https://connect.stripe.com/oauth/authorize",
    token_url: "https://connect.stripe.com/oauth/token",
    default_scopes: ["read_write"],
    supports_pkce: false,
  },
  custom: {
    authorize_url: "",
    token_url: "",
    default_scopes: [],
    supports_pkce: true,
  },
} as const;

export type BuiltinOAuthProviderKey = keyof typeof BUILTIN_OAUTH_PROVIDERS;

export interface OAuthProviderRecord {
  project_ref: string;
  provider_key: string;
  provider_kind: BuiltinOAuthProviderKey;
  client_id: string;
  client_secret_configured: boolean;
  authorize_url: string;
  token_url: string;
  scopes: string[];
  redirect_uri: string | null;
  pkce_enabled: boolean;
  updated_at: string;
}

export interface UpsertOAuthProviderInput {
  provider_kind?: BuiltinOAuthProviderKey;
  client_id: string;
  client_secret?: string;
  authorize_url?: string;
  token_url?: string;
  scopes?: string[];
  redirect_uri?: string | null;
  pkce_enabled?: boolean;
}

export interface UserConnectionRecord {
  id: string;
  project_ref: string;
  user_id: string;
  provider_key: string;
  external_account_id: string | null;
  scopes: string[];
  expires_at: string | null;
  status: "active" | "refresh_failed" | "revoked";
  last_error: string | null;
  has_refresh_token: boolean;
  metadata: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface UserConnectionsDependencies {
  db?: SQL;
  findProject?: (ref: string) => Promise<Project | null>;
  encrypt?: (projectRef: string, name: string, plaintext: string) => Promise<string>;
  decrypt?: (projectRef: string, name: string, ciphertext: string) => Promise<string>;
  acquireLock?: (projectRef: string, key: string, owner: string, ttlMs: number) => Promise<boolean>;
  releaseLock?: (projectRef: string, key: string, owner: string) => Promise<void>;
  evaluateEgress?: (projectRef: string, url: string) => Promise<{ url: string; bypassAllowed: boolean }>;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

const PROVIDER_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export function buildPkceChallenge(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function validateProviderKey(raw: string): string {
  const key = raw.trim().toLowerCase();
  if (!PROVIDER_KEY_RE.test(key)) {
    throw new ValidationError("provider_key must match ^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$");
  }
  return key;
}

export class UserConnectionsService {
  private readonly schemaReadyByDb = new WeakMap<object, Promise<void>>();
  private readonly deps: UserConnectionsDependencies;

  constructor(deps: UserConnectionsDependencies = {}) {
    this.deps = deps;
  }

  private get db(): SQL {
    return this.deps.db ?? sql;
  }

  private nowMs(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private async getProjectOrThrow(projectRef: string): Promise<Project> {
    const project = this.deps.findProject
      ? await this.deps.findProject(projectRef)
      : await projectRepository.findByRef(projectRef);
    if (!project) throw new NotFoundError("Project", projectRef);
    return project;
  }

  async ensureSchema(): Promise<void> {
    const existing = this.schemaReadyByDb.get(this.db);
    if (existing) {
      await existing;
      return;
    }
    const init = this.db.unsafe(`
      CREATE TABLE IF NOT EXISTS project_oauth_providers (
        project_ref text NOT NULL,
        provider_key text NOT NULL,
        provider_kind text NOT NULL,
        client_id text NOT NULL,
        client_secret_enc text,
        authorize_url text NOT NULL,
        token_url text NOT NULL,
        scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
        redirect_uri text,
        pkce_enabled boolean NOT NULL DEFAULT true,
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        PRIMARY KEY (project_ref, provider_key)
      );

      CREATE TABLE IF NOT EXISTS project_oauth_states (
        state text PRIMARY KEY,
        project_ref text NOT NULL,
        user_id text NOT NULL,
        provider_key text NOT NULL,
        code_verifier text,
        redirect_uri text NOT NULL,
        scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        expires_at timestamptz NOT NULL,
        consumed_at timestamptz,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp()
      );
      CREATE INDEX IF NOT EXISTS idx_project_oauth_states_exp
        ON project_oauth_states (expires_at);

      CREATE TABLE IF NOT EXISTS project_user_connections (
        id text PRIMARY KEY,
        project_ref text NOT NULL,
        user_id text NOT NULL,
        provider_key text NOT NULL,
        external_account_id text,
        access_token_enc text NOT NULL,
        refresh_token_enc text,
        scopes jsonb NOT NULL DEFAULT '[]'::jsonb,
        expires_at timestamptz,
        status text NOT NULL DEFAULT 'active',
        last_error text,
        metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
        UNIQUE (project_ref, user_id, provider_key)
      );
      CREATE INDEX IF NOT EXISTS idx_project_user_conn_lookup
        ON project_user_connections (project_ref, user_id, provider_key);
      CREATE INDEX IF NOT EXISTS idx_project_user_conn_expiring
        ON project_user_connections (status, expires_at)
        WHERE status = 'active' AND refresh_token_enc IS NOT NULL;
    `).then(() => undefined).catch((err: unknown) => {
      this.schemaReadyByDb.delete(this.db);
      throw err;
    });
    this.schemaReadyByDb.set(this.db, init);
    await init;
  }

  private async encryptValue(projectRef: string, name: string, plaintext: string): Promise<string> {
    if (this.deps.encrypt) {
      return await this.deps.encrypt(projectRef, name, plaintext);
    }
    const res = await kmsService.encrypt(
      plaintext,
      { projectRef, scope: "user-connections", name },
      { db: this.db, skipAudit: true },
    );
    return res.ciphertext;
  }

  private async decryptValue(projectRef: string, name: string, ciphertext: string): Promise<string> {
    if (this.deps.decrypt) {
      return await this.deps.decrypt(projectRef, name, ciphertext);
    }
    return await kmsService.decrypt(
      ciphertext,
      { projectRef, scope: "user-connections", name },
      { db: this.db, skipAudit: true },
    );
  }

  private async evaluateOutbound(projectRef: string, rawUrl: string): Promise<string> {
    if (this.deps.evaluateEgress) {
      const checked = await this.deps.evaluateEgress(projectRef, rawUrl);
      return new URL(checked.url).toString();
    }
    try {
      const [policy, decision] = await Promise.all([
        egressProxyService.getPolicy(projectRef),
        egressProxyService.evaluateUrl(projectRef, "user_connections", rawUrl),
      ]);
      if (!decision.allowed) {
        throw new AppError(decision.reason, 403, decision.code);
      }
      const parsed = validateOutboundHttpUrl(decision.url, {
        allowPrivateAddresses: policy.allow_private_addresses,
      });
      if (!parsed.ok) {
        throw new AppError(parsed.error, 403, "EGRESS_POLICY_DENIED");
      }
      return parsed.url;
    } catch (error: unknown) {
      if (error instanceof EgressPolicyError) {
        throw new AppError(error.message, error.statusCode, error.code);
      }
      throw error;
    }
  }

  private async acquireRefreshLock(projectRef: string, key: string, owner: string): Promise<boolean> {
    if (this.deps.acquireLock) {
      return await this.deps.acquireLock(projectRef, key, owner, 15_000);
    }
    const res = await distributedLockService.acquire(projectRef, {
      key,
      owner,
      ttl_ms: 15_000,
    });
    return res.acquired;
  }

  private async releaseRefreshLock(projectRef: string, key: string, owner: string): Promise<void> {
    if (this.deps.releaseLock) {
      await this.deps.releaseLock(projectRef, key, owner);
      return;
    }
    await distributedLockService.release(projectRef, { key, owner }).catch(() => undefined);
  }

  async upsertProvider(
    projectRef: string,
    providerKeyRaw: string,
    input: UpsertOAuthProviderInput,
  ): Promise<OAuthProviderRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const providerKey = validateProviderKey(providerKeyRaw);
    const providerKind = input.provider_kind
      ?? ((providerKey in BUILTIN_OAUTH_PROVIDERS ? providerKey : "custom") as BuiltinOAuthProviderKey);
    const preset = BUILTIN_OAUTH_PROVIDERS[providerKind] ?? BUILTIN_OAUTH_PROVIDERS.custom;

    const authorizeUrl = (input.authorize_url?.trim() || preset.authorize_url).trim();
    const tokenUrl = (input.token_url?.trim() || preset.token_url).trim();
    if (!authorizeUrl || !tokenUrl) {
      throw new ValidationError("authorize_url and token_url are required for custom OAuth providers");
    }
    if (!input.client_id?.trim()) {
      throw new ValidationError("client_id is required");
    }

    const existingRows = await this.db`
      SELECT client_secret_enc
      FROM project_oauth_providers
      WHERE project_ref = ${projectRef} AND provider_key = ${providerKey}
      LIMIT 1
    `;
    const existing = existingRows[0] as Record<string, unknown> | undefined;
    let secretEnc = typeof existing?.["client_secret_enc"] === "string"
      ? existing["client_secret_enc"]
      : null;

    if (input.client_secret !== undefined) {
      secretEnc = input.client_secret.trim()
        ? await this.encryptValue(projectRef, `oauth:${providerKey}:client_secret`, input.client_secret.trim())
        : null;
    }

    const scopes = input.scopes ?? [...preset.default_scopes];
    const pkceEnabled = input.pkce_enabled !== undefined ? input.pkce_enabled : preset.supports_pkce;

    const rows = await this.db`
      INSERT INTO project_oauth_providers (
        project_ref, provider_key, provider_kind, client_id, client_secret_enc,
        authorize_url, token_url, scopes, redirect_uri, pkce_enabled, updated_at
      )
      VALUES (
        ${projectRef}, ${providerKey}, ${providerKind}, ${input.client_id.trim()}, ${secretEnc},
        ${authorizeUrl}, ${tokenUrl}, ${JSON.stringify(scopes)}::text::jsonb, ${input.redirect_uri ?? null},
        ${pkceEnabled}, NOW()
      )
      ON CONFLICT (project_ref, provider_key)
      DO UPDATE SET
        provider_kind = EXCLUDED.provider_kind,
        client_id = EXCLUDED.client_id,
        client_secret_enc = EXCLUDED.client_secret_enc,
        authorize_url = EXCLUDED.authorize_url,
        token_url = EXCLUDED.token_url,
        scopes = EXCLUDED.scopes,
        redirect_uri = EXCLUDED.redirect_uri,
        pkce_enabled = EXCLUDED.pkce_enabled,
        updated_at = NOW()
      RETURNING *
    `;
    return this.mapProviderRow((rows[0] as Record<string, unknown>) ?? {});
  }

  async listProviders(projectRef: string): Promise<OAuthProviderRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      SELECT *
      FROM project_oauth_providers
      WHERE project_ref = ${projectRef}
      ORDER BY provider_key ASC
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapProviderRow(r));
  }

  async deleteProvider(projectRef: string, providerKeyRaw: string): Promise<{ deleted: boolean; provider_key: string }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const providerKey = validateProviderKey(providerKeyRaw);
    const rows = await this.db`
      DELETE FROM project_oauth_providers
      WHERE project_ref = ${projectRef} AND provider_key = ${providerKey}
      RETURNING provider_key
    `;
    if (rows.length === 0) throw new NotFoundError("OAuth provider", providerKey);
    return { deleted: true, provider_key: providerKey };
  }

  async startAuthorization(
    projectRef: string,
    input: {
      user_id: string;
      provider_key: string;
      redirect_uri?: string;
      scopes?: string[];
      state_ttl_sec?: number;
      metadata?: Record<string, unknown>;
    },
  ): Promise<{ authorization_url: string; state: string; expires_at: string; pkce_enabled: boolean }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const userId = input.user_id?.trim();
    if (!userId) throw new ValidationError("user_id is required");
    const providerKey = validateProviderKey(input.provider_key);

    const rows = await this.db`
      SELECT * FROM project_oauth_providers
      WHERE project_ref = ${projectRef} AND provider_key = ${providerKey}
      LIMIT 1
    `;
    const providerRow = rows[0] as Record<string, unknown> | undefined;
    if (!providerRow) throw new NotFoundError("OAuth provider", providerKey);

    const redirectUri = input.redirect_uri?.trim()
      || (typeof providerRow["redirect_uri"] === "string" ? providerRow["redirect_uri"].trim() : "");
    if (!redirectUri) throw new ValidationError("redirect_uri is required");

    const scopes = input.scopes && input.scopes.length > 0
      ? input.scopes
      : ((providerRow["scopes"] as string[] | undefined) ?? []);
    const pkceEnabled = Boolean(providerRow["pkce_enabled"]);
    const state = randomBytes(24).toString("base64url");
    const codeVerifier = pkceEnabled ? randomBytes(32).toString("base64url") : null;
    const ttlMs = Math.max(60, Math.min(3600, Math.trunc(input.state_ttl_sec ?? 600))) * 1000;
    const expiresAt = new Date(this.nowMs() + ttlMs).toISOString();

    await this.db`
      INSERT INTO project_oauth_states (
        state, project_ref, user_id, provider_key, code_verifier, redirect_uri, scopes, metadata, expires_at
      )
      VALUES (
        ${state}, ${projectRef}, ${userId}, ${providerKey}, ${codeVerifier}, ${redirectUri},
        ${JSON.stringify(scopes)}::text::jsonb, ${JSON.stringify(input.metadata ?? {})}::text::jsonb,
        ${expiresAt}::timestamptz
      )
    `;

    const authUrl = new URL(String(providerRow["authorize_url"]));
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", String(providerRow["client_id"]));
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("state", state);
    if (scopes.length > 0) authUrl.searchParams.set("scope", scopes.join(" "));
    if (codeVerifier) {
      authUrl.searchParams.set("code_challenge", buildPkceChallenge(codeVerifier));
      authUrl.searchParams.set("code_challenge_method", "S256");
    }

    return {
      authorization_url: authUrl.toString(),
      state,
      expires_at: expiresAt,
      pkce_enabled: pkceEnabled,
    };
  }

  async completeCallback(
    projectRef: string,
    input: { state: string; code: string; external_account_id?: string },
  ): Promise<UserConnectionRecord> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();

    const state = input.state?.trim();
    const code = input.code?.trim();
    if (!state || !code) throw new ValidationError("state and code are required");

    const nowIso = new Date(this.nowMs()).toISOString();
    const consumedRows = await this.db`
      UPDATE project_oauth_states
      SET consumed_at = ${nowIso}::timestamptz
      WHERE state = ${state}
        AND project_ref = ${projectRef}
        AND consumed_at IS NULL
        AND expires_at > ${nowIso}::timestamptz
      RETURNING *
    `;
    const stateRow = consumedRows[0] as Record<string, unknown> | undefined;
    if (!stateRow) {
      throw new AppError("Invalid, expired, or already consumed OAuth state", 400, "OAUTH_STATE_INVALID");
    }

    const providerKey = String(stateRow["provider_key"]);
    const userId = String(stateRow["user_id"]);
    const providerRows = await this.db`
      SELECT * FROM project_oauth_providers
      WHERE project_ref = ${projectRef} AND provider_key = ${providerKey}
      LIMIT 1
    `;
    const providerRow = providerRows[0] as Record<string, unknown> | undefined;
    if (!providerRow) throw new NotFoundError("OAuth provider", providerKey);

    const tokenUrl = await this.evaluateOutbound(projectRef, String(providerRow["token_url"]));
    const clientSecret = typeof providerRow["client_secret_enc"] === "string"
      ? await this.decryptValue(projectRef, `oauth:${providerKey}:client_secret`, providerRow["client_secret_enc"])
      : undefined;

    const form = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      client_id: String(providerRow["client_id"]),
      redirect_uri: String(stateRow["redirect_uri"]),
    });
    if (clientSecret) form.set("client_secret", clientSecret);
    if (typeof stateRow["code_verifier"] === "string" && stateRow["code_verifier"]) {
      form.set("code_verifier", stateRow["code_verifier"]);
    }

    const fetcher = this.deps.fetchImpl ?? fetch;
    const response = await fetcher(tokenUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      },
      body: form.toString(),
    });
    const tokenPayload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok || typeof tokenPayload["access_token"] !== "string" || !tokenPayload["access_token"]) {
      throw new AppError(
        `OAuth token exchange failed (${response.status}): ${String(tokenPayload["error_description"] ?? tokenPayload["error"] ?? "unknown error")}`,
        502,
        "OAUTH_EXCHANGE_FAILED",
      );
    }

    const accessToken = String(tokenPayload["access_token"]);
    const refreshToken = typeof tokenPayload["refresh_token"] === "string" && tokenPayload["refresh_token"]
      ? String(tokenPayload["refresh_token"])
      : null;
    const expiresInSec = Number(tokenPayload["expires_in"] ?? 0);
    const expiresAt = Number.isFinite(expiresInSec) && expiresInSec > 0
      ? new Date(this.nowMs() + expiresInSec * 1000).toISOString()
      : null;
    const grantedScopes = typeof tokenPayload["scope"] === "string"
      ? String(tokenPayload["scope"]).split(/[\s,]+/).filter(Boolean)
      : ((stateRow["scopes"] as string[] | undefined) ?? []);

    const [accessEnc, refreshEnc] = await Promise.all([
      this.encryptValue(projectRef, `conn:${userId}:${providerKey}:access`, accessToken),
      refreshToken
        ? this.encryptValue(projectRef, `conn:${userId}:${providerKey}:refresh`, refreshToken)
        : Promise.resolve(null),
    ]);

    const id = randomUUID();
    const externalAccountId = input.external_account_id?.trim()
      || (typeof tokenPayload["account_id"] === "string" ? tokenPayload["account_id"] : null);

    const saved = await this.db`
      INSERT INTO project_user_connections (
        id, project_ref, user_id, provider_key, external_account_id,
        access_token_enc, refresh_token_enc, scopes, expires_at, status, last_error, metadata, created_at, updated_at
      )
      VALUES (
        ${id}, ${projectRef}, ${userId}, ${providerKey}, ${externalAccountId},
        ${accessEnc}, ${refreshEnc}, ${JSON.stringify(grantedScopes)}::text::jsonb,
        ${expiresAt}::timestamptz, 'active', NULL, ${JSON.stringify(stateRow["metadata"] ?? {})}::text::jsonb,
        NOW(), NOW()
      )
      ON CONFLICT (project_ref, user_id, provider_key)
      DO UPDATE SET
        external_account_id = COALESCE(EXCLUDED.external_account_id, project_user_connections.external_account_id),
        access_token_enc = EXCLUDED.access_token_enc,
        refresh_token_enc = COALESCE(EXCLUDED.refresh_token_enc, project_user_connections.refresh_token_enc),
        scopes = EXCLUDED.scopes,
        expires_at = EXCLUDED.expires_at,
        status = 'active',
        last_error = NULL,
        updated_at = NOW()
      RETURNING *
    `;

    return this.mapConnectionRow((saved[0] as Record<string, unknown>) ?? {});
  }

  private async loadConnectionRow(
    projectRef: string,
    userId: string,
    providerKey: string,
  ): Promise<Record<string, unknown>> {
    const rows = await this.db`
      SELECT *
      FROM project_user_connections
      WHERE project_ref = ${projectRef} AND user_id = ${userId} AND provider_key = ${providerKey}
      LIMIT 1
    `;
    const row = rows[0] as Record<string, unknown> | undefined;
    if (!row) throw new NotFoundError("User connection", `${userId}:${providerKey}`);
    return row;
  }

  async getAccessToken(
    projectRef: string,
    input: { user_id: string; provider_key: string; min_ttl_sec?: number; force_refresh?: boolean },
  ): Promise<{
    connection_id: string;
    provider_key: string;
    user_id: string;
    access_token: string;
    expires_at: string | null;
    refreshed: boolean;
  }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const userId = input.user_id?.trim();
    if (!userId) throw new ValidationError("user_id is required");
    const providerKey = validateProviderKey(input.provider_key);
    const minTtlMs = Math.max(0, Math.min(3600, Math.trunc(input.min_ttl_sec ?? 60))) * 1000;

    let row = await this.loadConnectionRow(projectRef, userId, providerKey);
    if (row["status"] === "revoked") {
      throw new AppError("User connection has been revoked", 403, "CONNECTION_REVOKED");
    }

    const needsRefresh = (r: Record<string, unknown>) => {
      if (input.force_refresh) return true;
      if (!r["expires_at"]) return false;
      const expMs = new Date(r["expires_at"] as string | number | Date).getTime();
      return Number.isFinite(expMs) && expMs <= this.nowMs() + minTtlMs;
    };

    if (!needsRefresh(row)) {
      const accessToken = await this.decryptValue(
        projectRef,
        `conn:${userId}:${providerKey}:access`,
        String(row["access_token_enc"]),
      );
      return {
        connection_id: String(row["id"]),
        provider_key: providerKey,
        user_id: userId,
        access_token: accessToken,
        expires_at: row["expires_at"] ? new Date(row["expires_at"] as string | number | Date).toISOString() : null,
        refreshed: false,
      };
    }

    if (typeof row["refresh_token_enc"] !== "string" || !row["refresh_token_enc"]) {
      throw new AppError("Access token expired and no refresh token is available", 401, "OAUTH_TOKEN_EXPIRED");
    }

    const lockKey = `oauth-refresh:${userId}:${providerKey}`;
    const owner = `refresh_${randomUUID()}`;
    const acquired = await this.acquireRefreshLock(projectRef, lockKey, owner);
    if (!acquired) {
      throw new AppError("Token refresh already in flight", 409, "OAUTH_REFRESH_CONTENDED");
    }

    try {
      // Double-check after acquiring lock in case a concurrent replica just refreshed it
      row = await this.loadConnectionRow(projectRef, userId, providerKey);
      if (!input.force_refresh && !needsRefresh(row)) {
        const freshToken = await this.decryptValue(
          projectRef,
          `conn:${userId}:${providerKey}:access`,
          String(row["access_token_enc"]),
        );
        return {
          connection_id: String(row["id"]),
          provider_key: providerKey,
          user_id: userId,
          access_token: freshToken,
          expires_at: row["expires_at"] ? new Date(row["expires_at"] as string | number | Date).toISOString() : null,
          refreshed: false,
        };
      }

      const providerRows = await this.db`
        SELECT * FROM project_oauth_providers
        WHERE project_ref = ${projectRef} AND provider_key = ${providerKey}
        LIMIT 1
      `;
      const providerRow = providerRows[0] as Record<string, unknown> | undefined;
      if (!providerRow) throw new NotFoundError("OAuth provider", providerKey);

      const refreshToken = await this.decryptValue(
        projectRef,
        `conn:${userId}:${providerKey}:refresh`,
        String(row["refresh_token_enc"]),
      );
      const clientSecret = typeof providerRow["client_secret_enc"] === "string"
        ? await this.decryptValue(projectRef, `oauth:${providerKey}:client_secret`, providerRow["client_secret_enc"])
        : undefined;
      const tokenUrl = await this.evaluateOutbound(projectRef, String(providerRow["token_url"]));

      const form = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: refreshToken,
        client_id: String(providerRow["client_id"]),
      });
      if (clientSecret) form.set("client_secret", clientSecret);

      const fetcher = this.deps.fetchImpl ?? fetch;
      const response = await fetcher(tokenUrl, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: form.toString(),
      });
      const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
      if (!response.ok || typeof payload["access_token"] !== "string" || !payload["access_token"]) {
        const errMsg = String(payload["error_description"] ?? payload["error"] ?? `HTTP ${response.status}`);
        await this.db`
          UPDATE project_user_connections
          SET status = 'refresh_failed', last_error = ${errMsg}, updated_at = NOW()
          WHERE id = ${String(row["id"])}
        `;
        throw new AppError(`OAuth token refresh failed: ${errMsg}`, 502, "OAUTH_REFRESH_FAILED");
      }

      const nextAccess = String(payload["access_token"]);
      const nextRefresh = typeof payload["refresh_token"] === "string" && payload["refresh_token"]
        ? String(payload["refresh_token"])
        : null;
      const expiresInSec = Number(payload["expires_in"] ?? 0);
      const nextExpiresAt = Number.isFinite(expiresInSec) && expiresInSec > 0
        ? new Date(this.nowMs() + expiresInSec * 1000).toISOString()
        : null;

      const [nextAccessEnc, nextRefreshEnc] = await Promise.all([
        this.encryptValue(projectRef, `conn:${userId}:${providerKey}:access`, nextAccess),
        nextRefresh
          ? this.encryptValue(projectRef, `conn:${userId}:${providerKey}:refresh`, nextRefresh)
          : Promise.resolve(null),
      ]);

      await this.db`
        UPDATE project_user_connections
        SET
          access_token_enc = ${nextAccessEnc},
          refresh_token_enc = COALESCE(${nextRefreshEnc}, refresh_token_enc),
          expires_at = ${nextExpiresAt}::timestamptz,
          status = 'active',
          last_error = NULL,
          updated_at = NOW()
        WHERE id = ${String(row["id"])}
      `;

      return {
        connection_id: String(row["id"]),
        provider_key: providerKey,
        user_id: userId,
        access_token: nextAccess,
        expires_at: nextExpiresAt,
        refreshed: true,
      };
    } finally {
      await this.releaseRefreshLock(projectRef, lockKey, owner);
    }
  }

  async proxyRequest(
    projectRef: string,
    input: {
      user_id: string;
      provider_key: string;
      url: string;
      method?: string;
      headers?: Record<string, string>;
      body?: string | Record<string, unknown> | null;
    },
  ): Promise<{ status: number; headers: Record<string, string>; body: unknown }> {
    const tokenRes = await this.getAccessToken(projectRef, {
      user_id: input.user_id,
      provider_key: input.provider_key,
    });
    const safeUrl = await this.evaluateOutbound(projectRef, input.url);
    const method = (input.method ?? "GET").toUpperCase();
    const outHeaders: Record<string, string> = { ...(input.headers ?? {}) };
    outHeaders["authorization"] = `Bearer ${tokenRes.access_token}`;

    let bodyStr: string | undefined;
    if (input.body !== undefined && input.body !== null && method !== "GET" && method !== "HEAD") {
      if (typeof input.body === "string") {
        bodyStr = input.body;
      } else {
        bodyStr = JSON.stringify(input.body);
        if (!outHeaders["content-type"] && !outHeaders["Content-Type"]) {
          outHeaders["content-type"] = "application/json";
        }
      }
    }

    const fetcher = this.deps.fetchImpl ?? fetch;
    const response = await fetcher(safeUrl, {
      method,
      headers: outHeaders,
      ...(bodyStr !== undefined ? { body: bodyStr } : {}),
    });
    const text = await response.text();
    let parsed: unknown = text;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      // keep raw text
    }

    const resHeaders: Record<string, string> = {};
    response.headers.forEach((v, k) => {
      if (k !== "set-cookie") resHeaders[k] = v;
    });

    return {
      status: response.status,
      headers: resHeaders,
      body: parsed,
    };
  }

  async listConnections(
    projectRef: string,
    filters: { user_id?: string; provider_key?: string; limit?: number } = {},
  ): Promise<UserConnectionRecord[]> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const bounded = Math.max(1, Math.min(200, Math.trunc(filters.limit ?? 50)));
    const rows = await this.db`
      SELECT *
      FROM project_user_connections
      WHERE project_ref = ${projectRef}
        AND (${filters.user_id ?? null}::text IS NULL OR user_id = ${filters.user_id ?? null})
        AND (${filters.provider_key ?? null}::text IS NULL OR provider_key = ${filters.provider_key ?? null})
      ORDER BY updated_at DESC
      LIMIT ${bounded}
    `;
    return (rows as unknown as Array<Record<string, unknown>>).map((r) => this.mapConnectionRow(r));
  }

  async revokeConnection(
    projectRef: string,
    connectionId: string,
  ): Promise<{ revoked: boolean; connection_id: string }> {
    await this.getProjectOrThrow(projectRef);
    await this.ensureSchema();
    const rows = await this.db`
      UPDATE project_user_connections
      SET status = 'revoked', updated_at = NOW()
      WHERE project_ref = ${projectRef} AND id = ${connectionId}
      RETURNING id
    `;
    if (rows.length === 0) throw new NotFoundError("User connection", connectionId);
    return { revoked: true, connection_id: connectionId };
  }

  async refreshExpiringConnections(limit = 20): Promise<{ checked: number; refreshed: number }> {
    try {
      await this.ensureSchema();
      const soonIso = new Date(this.nowMs() + 5 * 60_000).toISOString();
      const bounded = Math.max(1, Math.min(100, Math.trunc(limit)));
      const rows = await this.db`
        SELECT project_ref, user_id, provider_key
        FROM project_user_connections
        WHERE status = 'active'
          AND refresh_token_enc IS NOT NULL
          AND expires_at IS NOT NULL
          AND expires_at <= ${soonIso}::timestamptz
        ORDER BY expires_at ASC
        LIMIT ${bounded}
      `;
      let refreshed = 0;
      for (const row of rows as unknown as Array<Record<string, unknown>>) {
        try {
          const res = await this.getAccessToken(String(row["project_ref"]), {
            user_id: String(row["user_id"]),
            provider_key: String(row["provider_key"]),
            min_ttl_sec: 300,
          });
          if (res.refreshed) refreshed += 1;
        } catch {
          // Recorded on connection status
        }
      }
      return { checked: rows.length, refreshed };
    } catch {
      return { checked: 0, refreshed: 0 };
    }
  }

  private mapProviderRow(row: Record<string, unknown>): OAuthProviderRecord {
    return {
      project_ref: String(row["project_ref"]),
      provider_key: String(row["provider_key"]),
      provider_kind: String(row["provider_kind"]) as BuiltinOAuthProviderKey,
      client_id: String(row["client_id"]),
      client_secret_configured: Boolean(row["client_secret_enc"]),
      authorize_url: String(row["authorize_url"]),
      token_url: String(row["token_url"]),
      scopes: Array.isArray(row["scopes"]) ? (row["scopes"] as string[]) : [],
      redirect_uri: typeof row["redirect_uri"] === "string" ? row["redirect_uri"] : null,
      pkce_enabled: Boolean(row["pkce_enabled"]),
      updated_at: new Date((row["updated_at"] as string | number | Date) ?? Date.now()).toISOString(),
    };
  }

  private mapConnectionRow(row: Record<string, unknown>): UserConnectionRecord {
    return {
      id: String(row["id"]),
      project_ref: String(row["project_ref"]),
      user_id: String(row["user_id"]),
      provider_key: String(row["provider_key"]),
      external_account_id: typeof row["external_account_id"] === "string" ? row["external_account_id"] : null,
      scopes: Array.isArray(row["scopes"]) ? (row["scopes"] as string[]) : [],
      expires_at: row["expires_at"] ? new Date(row["expires_at"] as string | number | Date).toISOString() : null,
      status: (String(row["status"] ?? "active") as UserConnectionRecord["status"]),
      last_error: typeof row["last_error"] === "string" ? row["last_error"] : null,
      has_refresh_token: Boolean(row["refresh_token_enc"]),
      metadata: (row["metadata"] as Record<string, unknown>) ?? {},
      created_at: new Date((row["created_at"] as string | number | Date) ?? Date.now()).toISOString(),
      updated_at: new Date((row["updated_at"] as string | number | Date) ?? Date.now()).toISOString(),
    };
  }
}

export const userConnectionsService = new UserConnectionsService();
