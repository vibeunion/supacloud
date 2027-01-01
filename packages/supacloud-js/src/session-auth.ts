import type { FetchTransport } from "./bounded-rpc-fetch.js";
import { MiniProgramHeaders } from "./miniprogram/fetch.js";
import {
  createPkceChallenge,
  SupaCloudFerrisKeyOidcClient,
  type FerrisKeyOidcTokenResponse,
  type SmsOtpSendInput,
  type SmsOtpVerifyInput,
  type WechatMiniProgramLoginInput,
} from "./oidc-client.js";
import { decodeJwtPayloadClaims, resolveFetchTransport } from "./runtime-compat.js";

export class AuthError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly __isAuthError = true;

  constructor(message: string, status?: number, code?: string) {
    super(message);
    this.name = "AuthError";
    this.status = status;
    this.code = code;
  }
}

export interface User {
  id: string;
  aud: string;
  role?: string;
  email?: string;
  phone?: string;
  email_confirmed_at?: string;
  phone_confirmed_at?: string;
  last_sign_in_at?: string;
  app_metadata: Record<string, unknown>;
  user_metadata: Record<string, unknown>;
  created_at: string;
  updated_at?: string;
  is_anonymous?: boolean;
  [key: string]: unknown;
}

export interface Session {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  expires_at?: number;
  token_type: string;
  provider_token?: string | null;
  provider_refresh_token?: string | null;
  user: User;
}

export type AuthChangeEvent =
  | "INITIAL_SESSION"
  | "SIGNED_IN"
  | "SIGNED_OUT"
  | "TOKEN_REFRESHED"
  | "USER_UPDATED"
  | "PASSWORD_RECOVERY";

export interface AuthStateChangeSubscription {
  id: string;
  callback: (event: AuthChangeEvent, session: Session | null) => void;
  unsubscribe: () => void;
}

export interface SupaCloudAuthStorage {
  getItem(key: string): Promise<string | null> | string | null;
  setItem(key: string, value: string): Promise<void> | void;
  removeItem(key: string): Promise<void> | void;
}

export type SupaCloudAuthLockFunc = <R>(
  name: string,
  acquireTimeout: number,
  fn: () => Promise<R>,
) => Promise<R>;

export interface SupaCloudSessionAuthOptions {
  url: string;
  apikey?: string;
  headers?: Record<string, string>;
  storageKey?: string;
  storage?: SupaCloudAuthStorage;
  autoRefreshToken?: boolean;
  persistSession?: boolean;
  detectSessionInUrl?: boolean;
  flowType?: "pkce" | "implicit";
  lock?: SupaCloudAuthLockFunc;
  fetch?: FetchTransport;
  /** Zero-Fork FerrisKey realm (`projectRef`) when known. */
  realm?: string;
  /** Zero-Fork FerrisKey OIDC public client ID (`${projectRef}-web`). */
  clientId?: string;
  /** OIDC route style (`"realm"` or `"gateway"`). */
  oidcRouteStyle?: "realm" | "gateway";
}

function createDefaultStorage(): SupaCloudAuthStorage {
  const local = (globalThis as { localStorage?: SupaCloudAuthStorage }).localStorage;
  if (local && typeof local.getItem === "function" && typeof local.setItem === "function") {
    return {
      getItem: (k) => local.getItem(k),
      setItem: (k, v) => local.setItem(k, v),
      removeItem: (k) => local.removeItem(k),
    };
  }
  const memory = new Map<string, string>();
  return {
    getItem: (k) => memory.get(k) ?? null,
    setItem: (k, v) => {
      memory.set(k, v);
    },
    removeItem: (k) => {
      memory.delete(k);
    },
  };
}

function normalizeUserObject(
  raw: Record<string, unknown> | null | undefined,
  jwtClaims: Record<string, unknown> | null,
): User {
  const src = raw ?? jwtClaims ?? {};
  const id =
    (typeof src["id"] === "string" && src["id"].trim()) ||
    (typeof src["sub"] === "string" && src["sub"].trim()) ||
    (typeof jwtClaims?.["sub"] === "string" && jwtClaims["sub"].trim()) ||
    "anonymous";
  const nowIso = new Date().toISOString();
  const phone =
    typeof src["phone"] === "string"
      ? src["phone"]
      : typeof src["phone_number"] === "string"
        ? src["phone_number"]
        : "";
  const userMeta =
    src["user_metadata"] && typeof src["user_metadata"] === "object" && !Array.isArray(src["user_metadata"])
      ? (src["user_metadata"] as Record<string, unknown>)
      : {
          ...(typeof src["name"] === "string" ? { full_name: src["name"] } : {}),
          ...(typeof src["preferred_username"] === "string"
            ? { preferred_username: src["preferred_username"] }
            : {}),
          ...(typeof src["picture"] === "string" ? { avatar_url: src["picture"] } : {}),
        };
  const appMeta =
    src["app_metadata"] && typeof src["app_metadata"] === "object" && !Array.isArray(src["app_metadata"])
      ? (src["app_metadata"] as Record<string, unknown>)
      : { provider: "ferriskey" };

  return {
    ...src,
    id,
    aud: typeof src["aud"] === "string" ? src["aud"] : "authenticated",
    role: typeof src["role"] === "string" ? src["role"] : "authenticated",
    email: typeof src["email"] === "string" ? src["email"] : "",
    phone,
    app_metadata: appMeta,
    user_metadata: userMeta,
    created_at: typeof src["created_at"] === "string" ? src["created_at"] : nowIso,
  };
}

/**
 * First-party, zero-GoTrue session authentication client backed by SupaCloud's
 * Zero-Fork FerrisKey OIDC 2.1 + PKCE and `auth-broker` endpoints.
 */
export class SupaCloudSessionAuthClient {
  readonly oidc: SupaCloudFerrisKeyOidcClient | undefined;
  private readonly authUrl: string;
  private readonly baseOrigin: string;
  private readonly apikey: string | undefined;
  private readonly baseHeaders: Record<string, string>;
  private readonly storage: SupaCloudAuthStorage;
  private readonly storageKey: string;
  private readonly persistSession: boolean;
  private readonly autoRefreshEnabled: boolean;
  private readonly fetchImpl: FetchTransport;

  private currentSession: Session | null = null;
  private hydrated = false;
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private inflightRefresh: Promise<{ data: { session: Session | null; user: User | null }; error: AuthError | null }> | null = null;
  private listenerSeq = 0;
  private readonly listeners = new Map<string, AuthStateChangeSubscription>();

  constructor(options: SupaCloudSessionAuthOptions) {
    this.authUrl = options.url.replace(/\/+$/, "");
    this.baseOrigin = this.authUrl.replace(/\/auth\/v1$/, "");
    this.apikey = options.apikey;
    this.baseHeaders = { ...(options.headers ?? {}) };
    this.storage = options.storage ?? createDefaultStorage();
    this.persistSession = options.persistSession !== false;
    this.autoRefreshEnabled = options.autoRefreshToken !== false;
    this.fetchImpl = resolveFetchTransport(options.fetch);

    let defaultHostKey = "supacloud";
    try {
      defaultHostKey = new URL(this.authUrl).hostname.split(".")[0] || "supacloud";
    } catch {
      // keep fallback key
    }
    this.storageKey = options.storageKey ?? `sb-${defaultHostKey}-auth-token`;

    if (options.realm) {
      this.oidc = new SupaCloudFerrisKeyOidcClient({
        baseUrl: this.baseOrigin,
        realm: options.realm,
        ...(options.clientId ? { clientId: options.clientId } : {}),
        routeStyle: options.oidcRouteStyle ?? "realm",
        ...(this.apikey ? { apikey: this.apikey } : {}),
        fetch: this.fetchImpl,
      });
    }
  }

  private buildRequestHeaders(jwt?: string): Record<string, string> {
    const bag = new MiniProgramHeaders(this.baseHeaders);
    if (this.apikey && !bag.has("apikey")) {
      bag.set("apikey", this.apikey);
    }
    if (jwt) {
      bag.set("authorization", `Bearer ${jwt}`);
    } else if (this.apikey && !bag.has("authorization")) {
      bag.set("authorization", `Bearer ${this.apikey}`);
    }
    return bag.toRecord();
  }

  private async ensureHydrated(): Promise<void> {
    if (this.hydrated) return;
    this.hydrated = true;
    if (!this.persistSession) return;
    try {
      const raw = await this.storage.getItem(this.storageKey);
      if (!raw) return;
      const parsed = JSON.parse(raw) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof (parsed as { access_token?: unknown }).access_token === "string" &&
        typeof (parsed as { refresh_token?: unknown }).refresh_token === "string"
      ) {
        this.currentSession = parsed as Session;
      }
    } catch {
      // Ignore malformed stored session
    }
  }

  private async saveSession(session: Session, event: AuthChangeEvent): Promise<void> {
    this.currentSession = session;
    this.hydrated = true;
    if (this.persistSession) {
      await this.storage.setItem(this.storageKey, JSON.stringify(session));
    }
    if (this.autoRefreshEnabled) {
      this.scheduleNextRefresh(session);
    }
    this.emit(event, session);
  }

  private scheduleNextRefresh(session: Session): void {
    this.clearRefreshTimer();
    const nowSec = Math.floor(Date.now() / 1000);
    const expSec = session.expires_at ?? nowSec + session.expires_in;
    const delayMs = Math.max(5_000, (expSec - nowSec - 30) * 1000);
    if (delayMs > 2_147_483_647) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      void this.refreshSession();
    }, delayMs);
  }

  private clearRefreshTimer(): void {
    if (this.refreshTimer !== null) {
      clearTimeout(this.refreshTimer);
      this.refreshTimer = null;
    }
  }

  private emit(event: AuthChangeEvent, session: Session | null): void {
    for (const sub of [...this.listeners.values()]) {
      try {
        sub.callback(event, session);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  /** Fast synchronous/async token getter used by sibling Postrust, Storage, and Functions clients. */
  async resolveAccessToken(): Promise<string | null> {
    await this.ensureHydrated();
    if (!this.currentSession) return null;
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      this.autoRefreshEnabled &&
      this.currentSession.expires_at !== undefined &&
      this.currentSession.expires_at - nowSec <= 15 &&
      this.currentSession.refresh_token
    ) {
      const { data } = await this.refreshSession();
      return data.session?.access_token ?? this.currentSession?.access_token ?? null;
    }
    return this.currentSession.access_token;
  }

  async getSession(): Promise<{ data: { session: Session | null }; error: AuthError | null }> {
    await this.ensureHydrated();
    if (!this.currentSession) {
      return { data: { session: null }, error: null };
    }
    const nowSec = Math.floor(Date.now() / 1000);
    if (
      this.currentSession.expires_at !== undefined &&
      this.currentSession.expires_at <= nowSec &&
      this.currentSession.refresh_token
    ) {
      const refreshed = await this.refreshSession();
      return { data: { session: refreshed.data.session }, error: refreshed.error };
    }
    return { data: { session: this.currentSession }, error: null };
  }

  async getUser(
    jwt?: string,
  ): Promise<{ data: { user: User | null }; error: AuthError | null }> {
    await this.ensureHydrated();
    const token = jwt ?? this.currentSession?.access_token;
    if (!token) {
      return {
        data: { user: null },
        error: new AuthError("Auth session missing!", 400, "session_missing"),
      };
    }
    try {
      const userUrl = this.oidc ? this.oidc.userinfoEndpoint : `${this.authUrl}/user`;
      const res = await this.fetchImpl(userUrl, {
        method: "GET",
        headers: this.buildRequestHeaders(token),
      });
      if (!res.ok) {
        const text = await res.text();
        return {
          data: { user: null },
          error: new AuthError(text || `HTTP ${res.status}`, res.status),
        };
      }
      const raw = (await res.json()) as Record<string, unknown>;
      const inner =
        raw["user"] && typeof raw["user"] === "object"
          ? (raw["user"] as Record<string, unknown>)
          : raw;
      return {
        data: { user: normalizeUserObject(inner, decodeJwtPayloadClaims(token)) },
        error: null,
      };
    } catch (err) {
      return {
        data: { user: null },
        error: new AuthError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async setSession(tokens: {
    access_token: string;
    refresh_token: string;
  }): Promise<{ data: { session: Session | null; user: User | null }; error: AuthError | null }> {
    if (!tokens.access_token || !tokens.refresh_token) {
      return {
        data: { session: null, user: null },
        error: new AuthError("Auth session missing!", 400, "session_missing"),
      };
    }
    const claims = decodeJwtPayloadClaims(tokens.access_token);
    const nowSec = Math.floor(Date.now() / 1000);
    const expClaim = typeof claims?.["exp"] === "number" ? claims["exp"] : undefined;

    if (expClaim !== undefined && expClaim <= nowSec) {
      return this.refreshSession({ refresh_token: tokens.refresh_token });
    }

    let resolvedUser: User;
    const userLookup = await this.getUser(tokens.access_token);
    if (userLookup.data.user) {
      resolvedUser = userLookup.data.user;
    } else if (claims) {
      resolvedUser = normalizeUserObject(null, claims);
    } else {
      return {
        data: { session: null, user: null },
        error: userLookup.error ?? new AuthError("Invalid JWT structure", 400, "invalid_jwt"),
      };
    }

    const expiresAt = expClaim ?? nowSec + 3600;
    const session: Session = {
      access_token: tokens.access_token,
      refresh_token: tokens.refresh_token,
      token_type: "bearer",
      expires_in: Math.max(1, expiresAt - nowSec),
      expires_at: expiresAt,
      user: resolvedUser,
    };
    await this.saveSession(session, "SIGNED_IN");
    return { data: { session, user: resolvedUser }, error: null };
  }

  async refreshSession(currentSession?: {
    refresh_token: string;
  }): Promise<{ data: { session: Session | null; user: User | null }; error: AuthError | null }> {
    await this.ensureHydrated();
    const refreshToken =
      currentSession?.refresh_token?.trim() || this.currentSession?.refresh_token?.trim() || "";
    if (!refreshToken) {
      return {
        data: { session: null, user: null },
        error: new AuthError("Auth session missing!", 400, "session_missing"),
      };
    }
    if (this.inflightRefresh && !currentSession) {
      return this.inflightRefresh;
    }

    const work = (async (): Promise<{
      data: { session: Session | null; user: User | null };
      error: AuthError | null;
    }> => {
      try {
        let payload: FerrisKeyOidcTokenResponse;
        if (this.oidc) {
          payload = await this.oidc.refreshSession(refreshToken);
        } else {
          const headers = this.buildRequestHeaders();
          headers["content-type"] = "application/json;charset=UTF-8";
          const res = await this.fetchImpl(`${this.authUrl}/token?grant_type=refresh_token`, {
            method: "POST",
            headers,
            body: JSON.stringify({ refresh_token: refreshToken }),
          });
          if (!res.ok) {
            const text = await res.text();
            return {
              data: { session: null, user: null },
              error: new AuthError(text || `Token refresh failed (${res.status})`, res.status),
            };
          }
          payload = (await res.json()) as FerrisKeyOidcTokenResponse;
        }

        const nowSec = Math.floor(Date.now() / 1000);
        const claims = decodeJwtPayloadClaims(payload.access_token);
        const expiresIn =
          typeof payload.expires_in === "number" && payload.expires_in > 0
            ? payload.expires_in
            : 3600;
        const expiresAt =
          (typeof claims?.["exp"] === "number" ? claims["exp"] : undefined) ??
          nowSec + expiresIn;
        const user = normalizeUserObject(
          (payload.user as Record<string, unknown> | undefined) ??
            (this.currentSession?.user as Record<string, unknown> | undefined),
          claims,
        );
        const nextSession: Session = {
          access_token: payload.access_token,
          refresh_token: payload.refresh_token ?? refreshToken,
          token_type: payload.token_type ?? "bearer",
          expires_in: expiresIn,
          expires_at: expiresAt,
          user,
        };
        await this.saveSession(nextSession, "TOKEN_REFRESHED");
        return { data: { session: nextSession, user }, error: null };
      } catch (err) {
        return {
          data: { session: null, user: null },
          error: new AuthError(err instanceof Error ? err.message : String(err)),
        };
      } finally {
        this.inflightRefresh = null;
      }
    })();

    if (!currentSession) {
      this.inflightRefresh = work;
    }
    return work;
  }

  async signOut(): Promise<{ error: AuthError | null }> {
    const prevRefresh = this.currentSession?.refresh_token;
    this.clearRefreshTimer();
    this.currentSession = null;
    this.hydrated = true;
    if (this.persistSession) {
      await this.storage.removeItem(this.storageKey);
    }
    if (this.oidc && prevRefresh) {
      const form = new URLSearchParams();
      form.set("client_id", this.oidc.clientId);
      form.set("refresh_token", prevRefresh);
      await this.fetchImpl(this.oidc.logoutEndpoint, {
        method: "POST",
        headers: {
          ...this.buildRequestHeaders(),
          "content-type": "application/x-www-form-urlencoded",
        },
        body: form.toString(),
      }).catch(() => {});
    }
    this.emit("SIGNED_OUT", null);
    return { error: null };
  }

  onAuthStateChange(
    callback: (event: AuthChangeEvent, session: Session | null) => void,
  ): { data: { subscription: AuthStateChangeSubscription } } {
    this.listenerSeq += 1;
    const id = `sub_${this.listenerSeq}`;
    const subscription: AuthStateChangeSubscription = {
      id,
      callback,
      unsubscribe: () => {
        this.listeners.delete(id);
      },
    };
    this.listeners.set(id, subscription);
    void this.ensureHydrated().then(() => {
      try {
        callback("INITIAL_SESSION", this.currentSession);
      } catch {
        // isolate subscriber errors
      }
    });
    return { data: { subscription } };
  }

  startAutoRefresh(): void {
    if (this.currentSession) {
      this.scheduleNextRefresh(this.currentSession);
    }
  }

  stopAutoRefresh(): void {
    this.clearRefreshTimer();
  }

  async signInWithOAuth(input: {
    provider: string;
    options?: {
      redirectTo?: string;
      scopes?: string;
      queryParams?: Record<string, string>;
      skipBrowserRedirect?: boolean;
    };
  }): Promise<{ data: { provider: string; url: string | null }; error: AuthError | null }> {
    try {
      const pkce = await createPkceChallenge();
      const redirectTo =
        input.options?.redirectTo ??
        ((globalThis as { location?: { origin?: string } }).location?.origin || this.baseOrigin);
      await this.storage.setItem(`${this.storageKey}-code-verifier`, pkce.codeVerifier);

      let url: string;
      if (this.oidc) {
        const builtUrl = new URL(
          this.oidc.buildAuthorizeUrl({
            redirectUri: redirectTo,
            codeChallenge: pkce.codeChallenge,
            ...(input.options?.scopes ? { scope: input.options.scopes } : {}),
            identityProviderAlias: input.provider,
          }),
        );
        if (input.options?.queryParams) {
          for (const [k, v] of Object.entries(input.options.queryParams)) {
            builtUrl.searchParams.set(k, v);
          }
        }
        url = builtUrl.toString();
      } else {
        const authorizeUrl = new URL(`${this.authUrl}/authorize`);
        authorizeUrl.searchParams.set("provider", input.provider);
        authorizeUrl.searchParams.set("redirect_to", redirectTo);
        authorizeUrl.searchParams.set("code_challenge", pkce.codeChallenge);
        authorizeUrl.searchParams.set("code_challenge_method", pkce.codeChallengeMethod);
        if (input.options?.scopes) authorizeUrl.searchParams.set("scopes", input.options.scopes);
        if (input.options?.queryParams) {
          for (const [k, v] of Object.entries(input.options.queryParams)) {
            authorizeUrl.searchParams.set(k, v);
          }
        }
        url = authorizeUrl.toString();
      }

      const loc = (globalThis as { location?: { assign?: (u: string) => void } }).location;
      if (!input.options?.skipBrowserRedirect && loc && typeof loc.assign === "function") {
        loc.assign(url);
      }
      return { data: { provider: input.provider, url }, error: null };
    } catch (err) {
      return {
        data: { provider: input.provider, url: null },
        error: new AuthError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async exchangeCodeForSession(
    authCodeOrInput:
      | string
      | { code: string; codeVerifier?: string; redirectUri?: string },
    explicitCodeVerifier?: string,
  ): Promise<{ data: { session: Session | null; user: User | null }; error: AuthError | null }> {
    try {
      const authCode =
        typeof authCodeOrInput === "string" ? authCodeOrInput : authCodeOrInput.code;
      const providedVerifier =
        typeof authCodeOrInput === "string"
          ? explicitCodeVerifier
          : authCodeOrInput.codeVerifier ?? explicitCodeVerifier;
      const providedRedirectUri =
        typeof authCodeOrInput === "string" ? undefined : authCodeOrInput.redirectUri;
      const verifier =
        providedVerifier ??
        (await this.storage.getItem(`${this.storageKey}-code-verifier`)) ??
        "";
      if (!verifier) {
        return {
          data: { session: null, user: null },
          error: new AuthError("PKCE code_verifier missing from storage", 400, "pkce_verifier_missing"),
        };
      }
      await this.storage.removeItem(`${this.storageKey}-code-verifier`);
      const redirectUri =
        providedRedirectUri ??
        ((globalThis as { location?: { origin?: string; pathname?: string } }).location
          ? `${(globalThis as { location: { origin: string; pathname: string } }).location.origin}${(globalThis as { location: { origin: string; pathname: string } }).location.pathname}`
          : this.baseOrigin);

      let tokens: FerrisKeyOidcTokenResponse;
      if (this.oidc) {
        tokens = await this.oidc.exchangeAuthorizationCode({
          code: authCode,
          codeVerifier: verifier,
          redirectUri,
        });
      } else {
        const headers = this.buildRequestHeaders();
        headers["content-type"] = "application/json;charset=UTF-8";
        const res = await this.fetchImpl(`${this.authUrl}/token?grant_type=pkce`, {
          method: "POST",
          headers,
          body: JSON.stringify({ auth_code: authCode, code_verifier: verifier }),
        });
        if (!res.ok) {
          return {
            data: { session: null, user: null },
            error: new AuthError(await res.text(), res.status),
          };
        }
        tokens = (await res.json()) as FerrisKeyOidcTokenResponse;
      }

      const nowSec = Math.floor(Date.now() / 1000);
      const claims = decodeJwtPayloadClaims(tokens.access_token);
      const expiresIn = tokens.expires_in || 3600;
      const expiresAt = (typeof claims?.["exp"] === "number" ? claims["exp"] : undefined) ?? nowSec + expiresIn;
      const user = normalizeUserObject(tokens.user as Record<string, unknown> | undefined, claims);
      const session: Session = {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token ?? "",
        token_type: tokens.token_type ?? "bearer",
        expires_in: expiresIn,
        expires_at: expiresAt,
        user,
      };
      await this.saveSession(session, "SIGNED_IN");
      return { data: { session, user }, error: null };
    } catch (err) {
      return {
        data: { session: null, user: null },
        error: new AuthError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async signInWithOtp(
    input: SmsOtpSendInput | { phone: string; options?: { channel?: "sms" } },
  ): Promise<{ data: { user: null; session: null; messageId?: string }; error: AuthError | null }> {
    try {
      const phone = input.phone;
      const headers = this.buildRequestHeaders();
      headers["content-type"] = "application/json";
      const res = await this.fetchImpl(`${this.authUrl}/otp`, {
        method: "POST",
        headers,
        body: JSON.stringify({ phone, channel: "sms" }),
      });
      if (!res.ok) {
        return {
          data: { user: null, session: null },
          error: new AuthError(await res.text(), res.status),
        };
      }
      const body = (await res.json()) as { message_id?: string };
      return {
        data: {
          user: null,
          session: null,
          ...(body.message_id ? { messageId: body.message_id } : {}),
        },
        error: null,
      };
    } catch (err) {
      return {
        data: { user: null, session: null },
        error: new AuthError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async verifyOtp(
    input: SmsOtpVerifyInput & { type?: string },
  ): Promise<{ data: { session: Session | null; user: User | null }; error: AuthError | null }> {
    try {
      const headers = this.buildRequestHeaders();
      headers["content-type"] = "application/json";
      const res = await this.fetchImpl(`${this.authUrl}/verify`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          phone: input.phone,
          token: input.token,
          type: input.type ?? "sms",
        }),
      });
      if (!res.ok) {
        return {
          data: { session: null, user: null },
          error: new AuthError(await res.text(), res.status),
        };
      }
      const tokens = (await res.json()) as FerrisKeyOidcTokenResponse;
      const nowSec = Math.floor(Date.now() / 1000);
      const claims = decodeJwtPayloadClaims(tokens.access_token);
      const expiresIn = tokens.expires_in || 3600;
      const expiresAt = (typeof claims?.["exp"] === "number" ? claims["exp"] : undefined) ?? nowSec + expiresIn;
      const user = normalizeUserObject(tokens.user as Record<string, unknown> | undefined, claims);
      const session: Session = {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token ?? "",
        token_type: tokens.token_type ?? "bearer",
        expires_in: expiresIn,
        expires_at: expiresAt,
        user,
      };
      await this.saveSession(session, "SIGNED_IN");
      return { data: { session, user }, error: null };
    } catch (err) {
      return {
        data: { session: null, user: null },
        error: new AuthError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  async signInWithWechatMiniProgram(
    input: WechatMiniProgramLoginInput,
  ): Promise<{
    data: { session: Session | null; user: User | null; wechat?: FerrisKeyOidcTokenResponse["wechat"] };
    error: AuthError | null;
  }> {
    try {
      const headers = this.buildRequestHeaders();
      headers["content-type"] = "application/json";
      const res = await this.fetchImpl(`${this.authUrl}/wechat/miniprogram`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          code: input.code,
          ...(input.phoneCode ? { phone_code: input.phoneCode } : {}),
          ...(input.encryptedData ? { encrypted_data: input.encryptedData } : {}),
          ...(input.iv ? { iv: input.iv } : {}),
          ...(input.nickname ? { nickname: input.nickname } : {}),
          ...(input.avatarUrl ? { avatar_url: input.avatarUrl } : {}),
        }),
      });
      if (!res.ok) {
        return {
          data: { session: null, user: null },
          error: new AuthError(await res.text(), res.status),
        };
      }
      const tokens = (await res.json()) as FerrisKeyOidcTokenResponse;
      const nowSec = Math.floor(Date.now() / 1000);
      const claims = decodeJwtPayloadClaims(tokens.access_token);
      const expiresIn = tokens.expires_in || 3600;
      const expiresAt = (typeof claims?.["exp"] === "number" ? claims["exp"] : undefined) ?? nowSec + expiresIn;
      const user = normalizeUserObject(tokens.user as Record<string, unknown> | undefined, claims);
      const session: Session = {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token ?? "",
        token_type: tokens.token_type ?? "bearer",
        expires_in: expiresIn,
        expires_at: expiresAt,
        user,
      };
      await this.saveSession(session, "SIGNED_IN");
      return {
        data: { session, user, ...(tokens.wechat ? { wechat: tokens.wechat } : {}) },
        error: null,
      };
    } catch (err) {
      return {
        data: { session: null, user: null },
        error: new AuthError(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  /** Retired GoTrue endpoint stub aligned with PR #3722 HTTP 410 UPGRADE_TO_OIDC_PKCE. */
  async signInWithPassword(_credentials: {
    email?: string;
    phone?: string;
    password: string;
  }): Promise<{ data: { user: User | null; session: Session | null }; error: AuthError | null }> {
    return {
      data: { user: null, session: null },
      error: new AuthError(
        "Direct password grant has been retired under Zero-Fork FerrisKey OIDC 2.1; use OIDC PKCE authorize flow instead.",
        410,
        "UPGRADE_TO_OIDC_PKCE",
      ),
    };
  }

  /** Retired GoTrue endpoint stub aligned with PR #3722 HTTP 410 UPGRADE_TO_OIDC_PKCE. */
  async signUp(_credentials: {
    email?: string;
    phone?: string;
    password: string;
    options?: Record<string, unknown>;
  }): Promise<{ data: { user: User | null; session: Session | null }; error: AuthError | null }> {
    return {
      data: { user: null, session: null },
      error: new AuthError(
        "Legacy GoTrue signup has been retired under Zero-Fork FerrisKey OIDC 2.1; use OIDC PKCE registration flow instead.",
        410,
        "UPGRADE_TO_OIDC_PKCE",
      ),
    };
  }

  /** Retired GoTrue endpoint stub aligned with PR #3722 HTTP 410 UPGRADE_TO_OIDC_PKCE. */
  async resetPasswordForEmail(
    _email: string,
    _options?: { redirectTo?: string },
  ): Promise<{ data: Record<string, never> | null; error: AuthError | null }> {
    return {
      data: null,
      error: new AuthError(
        "Legacy GoTrue recover has been retired under Zero-Fork FerrisKey OIDC 2.1; use FerrisKey OIDC password reset flow instead.",
        410,
        "UPGRADE_TO_OIDC_PKCE",
      ),
    };
  }
}
