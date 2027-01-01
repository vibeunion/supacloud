import { SupaCloudApiError } from "../api-error.js";
import type {
  FerrisKeyOidcTokenResponse,
  SmsOtpSendInput,
  SmsOtpVerifyInput,
  SupaCloudFerrisKeyOidcClient,
  WechatAuthCapabilitiesResponse,
  WechatMiniProgramSessionMeta,
  WechatMiniProgramUserInfoInput,
} from "../oidc-client.js";
import { decodeJwtPayloadClaims } from "../runtime-compat.js";
import type { MiniProgramStorageAdapter } from "./storage.js";
import {
  resolveMiniProgramHost,
  type MiniProgramHostLike,
  type MiniProgramPhoneEventDetail,
} from "./types.js";

export interface MinimalSupabaseAuthBridge {
  getSession(): Promise<{
    data: {
      session: {
        access_token: string;
        refresh_token?: string;
        expires_at?: number;
        user?: Record<string, unknown>;
      } | null;
    };
    error: unknown;
  }>;
  setSession(tokens: {
    access_token: string;
    refresh_token: string;
  }): Promise<{ data: unknown; error: unknown }>;
  refreshSession?(currentSession?: {
    refresh_token: string;
  }): Promise<{
    data: {
      session: {
        access_token: string;
        refresh_token?: string;
        expires_at?: number;
        user?: Record<string, unknown>;
      } | null;
    };
    error: unknown;
  }>;
  signOut?(): Promise<{ error: unknown }>;
}

export interface PersistedFerrisKeyMiniProgramSession {
  accessToken: string;
  refreshToken: string | null;
  expiresAtSec: number;
  user: Record<string, unknown> | null;
  wechat?: WechatMiniProgramSessionMeta;
}

export interface MiniProgramSignInOptions {
  /** Optional explicit `wx.login()` code; when omitted, `host.login()` is invoked automatically. */
  code?: string;
  /** Optional `<button open-type="getPhoneNumber">` `detail.code`. */
  phoneCode?: string;
  /** Optional legacy encrypted phone payload. */
  encryptedData?: string;
  /** Optional legacy AES-128-CBC IV. */
  iv?: string;
  /** Optional user nickname synced on login. */
  nickname?: string;
  /** Optional user avatar URL synced on login. */
  avatarUrl?: string;
  /** Optional WeChat userInfo object (`{ nickName, avatarUrl }`). */
  userInfo?: WechatMiniProgramUserInfoInput;
  /** Login timeout in milliseconds passed to `wx.login`. Defaults to `10000`. */
  timeoutMs?: number;
}

export interface MiniProgramEnsureSessionOptions extends MiniProgramSignInOptions {
  /**
   * Minimum remaining token validity window in seconds before refreshing or silently re-signing in.
   * Defaults to `60`.
   */
  minValiditySeconds?: number;
  /** Force a fresh `wx.login()` exchange ignoring cached local session. Defaults to `false`. */
  forceReauth?: boolean;
}

export interface MiniProgramSubscribeMessageResult {
  accepted: string[];
  rejected: string[];
  banned: string[];
  raw: Record<string, string>;
}

export interface MiniProgramAuthOptions {
  oidc: SupaCloudFerrisKeyOidcClient;
  host?: MiniProgramHostLike;
  /** Optional Mini-Program storage adapter (`wx.setStorageSync`) for native FerrisKey OIDC session persistence. */
  storage?: MiniProgramStorageAdapter;
  /** Key under `storage` where FerrisKey OIDC session state is persisted. Defaults to `"ferriskey.oidc.session"`. */
  storageKey?: string;
  /** Optional `@supabase/supabase-js` auth bridge when Postrust / Storage / Functions share the session. */
  supabaseAuth?: MinimalSupabaseAuthBridge;
}

export interface MiniProgramAuthClient {
  readonly oidc: SupaCloudFerrisKeyOidcClient;
  /** Calls `wx.login()` (singleflight deduplicated), exchanges FerrisKey RFC 8693 ES256 JWT, and persists locally. */
  signIn(options?: MiniProgramSignInOptions): Promise<FerrisKeyOidcTokenResponse>;
  /** Reads persisted FerrisKey OIDC session from memory or `wx.getStorageSync` without network I/O. */
  getSession(): Promise<PersistedFerrisKeyMiniProgramSession | null>;
  /** Returns active FerrisKey ES256 access token (auto-refreshing via FerrisKey OIDC if expiring), or `null` if signed out. */
  getAccessToken(minValiditySeconds?: number): Promise<string | null>;
  /** Returns active valid session token, refreshes via FerrisKey OIDC if expiring, or falls back to silent `signIn()`. */
  ensureSession(options?: MiniProgramEnsureSessionOptions): Promise<{
    accessToken: string;
    refreshToken: string | null;
    user: Record<string, unknown> | null;
  }>;
  /**
   * Binds or updates the current user's verified phone number directly from WeChat
   * `<button open-type="getPhoneNumber" bindgetphonenumber="...">` `event.detail` or `{ phoneCode }`.
   */
  bindPhoneNumber(
    detailOrPhoneCode: string | MiniProgramPhoneEventDetail,
  ): Promise<FerrisKeyOidcTokenResponse>;
  /** Sends a Tencent Cloud / SupaCloud SMS OTP via `/auth/v1/otp`. */
  sendSmsOtp(input: SmsOtpSendInput): Promise<{ message_id: string; phone?: string }>;
  /** Verifies an SMS OTP via `/auth/v1/verify` (FerrisKey RFC 8693) and persists the session. */
  signInWithSmsOtp(input: SmsOtpVerifyInput): Promise<FerrisKeyOidcTokenResponse>;
  /** Queries enabled WeChat channels (`GET /auth/v1/wechat`). */
  getWechatCapabilities(): Promise<WechatAuthCapabilitiesResponse>;
  /** Checks whether the native WeChat session key is still valid (`wx.checkSession`). */
  checkWechatSession(): Promise<boolean>;
  /** Requests WeChat Mini-Program template message subscriptions (`wx.requestSubscribeMessage`). */
  requestSubscribeMessages(tmplIds: readonly string[]): Promise<MiniProgramSubscribeMessageResult>;
  /** Clears persisted FerrisKey OIDC session and optional `supabase.auth` session state. */
  signOut(): Promise<void>;
}

function requestHostLoginCode(host: MiniProgramHostLike, timeoutMs = 10_000): Promise<string> {
  if (typeof host.login !== "function") {
    throw new Error(
      "Mini-Program host does not implement login(options); pass an explicit { code } to signIn().",
    );
  }
  return new Promise<string>((resolve, reject) => {
    host.login!({
      timeout: timeoutMs,
      success: (res) => {
        const code = typeof res?.code === "string" ? res.code.trim() : "";
        if (!code) {
          reject(new Error(`Mini-Program login returned empty code (${res?.errMsg ?? "no errMsg"})`));
          return;
        }
        resolve(code);
      },
      fail: (err) => {
        reject(new Error(`Mini-Program login failed: ${err?.errMsg ?? "unknown error"}`));
      },
    });
  });
}

function decodeJwtExpSeconds(jwt: string): number | null {
  const payload = decodeJwtPayloadClaims(jwt);
  if (!payload) return null;
  const exp = payload["exp"];
  return typeof exp === "number" && Number.isFinite(exp) ? exp : null;
}

function decodeJwtFallbackUser(jwt: string): Record<string, unknown> | null {
  const claims = decodeJwtPayloadClaims(jwt);
  if (!claims || typeof claims["sub"] !== "string" || !claims["sub"].trim()) return null;
  return {
    id: claims["sub"].trim(),
    sub: claims["sub"].trim(),
    ...(typeof claims["email"] === "string" ? { email: claims["email"] } : {}),
    ...(typeof claims["phone"] === "string"
      ? { phone: claims["phone"] }
      : typeof claims["phone_number"] === "string"
        ? { phone: claims["phone_number"] }
        : {}),
    ...(claims["user_metadata"] && typeof claims["user_metadata"] === "object"
      ? { user_metadata: claims["user_metadata"] }
      : {}),
  };
}

/**
 * High-level Mini-Program authentication orchestrator over Zero-Fork FerrisKey (`v0.10.x`)
 * RFC 8693 WeChat Mini-Program & SMS OTP endpoints. Works standalone without `@supabase/supabase-js`
 * and optionally synchronizes tokens into `supabase.auth` when Postrust is co-mounted.
 */
export function createMiniProgramAuth(options: MiniProgramAuthOptions): MiniProgramAuthClient {
  const host = resolveMiniProgramHost(options.host);
  const { oidc, storage, supabaseAuth } = options;
  const storageKey = options.storageKey?.trim() || "ferriskey.oidc.session";
  let inflightSignIn: Promise<FerrisKeyOidcTokenResponse> | null = null;
  let inflightRefresh: Promise<PersistedFerrisKeyMiniProgramSession | null> | null = null;
  let cachedSession: PersistedFerrisKeyMiniProgramSession | null = null;
  let storageHydrated = false;

  const hydrateFromStorage = async (): Promise<PersistedFerrisKeyMiniProgramSession | null> => {
    if (cachedSession) return cachedSession;
    if (storageHydrated || !storage) return cachedSession;
    storageHydrated = true;
    try {
      const raw = await storage.getItem(storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as unknown;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof (parsed as { accessToken?: unknown }).accessToken === "string" &&
        typeof (parsed as { expiresAtSec?: unknown }).expiresAtSec === "number"
      ) {
        const rec = parsed as PersistedFerrisKeyMiniProgramSession;
        cachedSession = {
          accessToken: rec.accessToken,
          refreshToken: typeof rec.refreshToken === "string" ? rec.refreshToken : null,
          expiresAtSec: rec.expiresAtSec,
          user: rec.user && typeof rec.user === "object" ? rec.user : null,
          ...(rec.wechat ? { wechat: rec.wechat } : {}),
        };
      }
    } catch {
      // Ignore corrupted cached payload
    }
    return cachedSession;
  };

  const persistTokens = async (
    tokens: FerrisKeyOidcTokenResponse,
    previousUser?: Record<string, unknown> | null,
  ): Promise<PersistedFerrisKeyMiniProgramSession> => {
    const nowSec = Math.floor(Date.now() / 1000);
    const jwtExp = decodeJwtExpSeconds(tokens.access_token);
    const resolvedUser =
      tokens.user ?? previousUser ?? decodeJwtFallbackUser(tokens.access_token) ?? null;
    const nextSession: PersistedFerrisKeyMiniProgramSession = {
      accessToken: tokens.access_token,
      refreshToken: tokens.refresh_token ?? cachedSession?.refreshToken ?? null,
      expiresAtSec: jwtExp ?? nowSec + Math.max(60, tokens.expires_in || 3600),
      user: resolvedUser,
      ...(tokens.wechat ? { wechat: tokens.wechat } : {}),
    };
    cachedSession = nextSession;
    storageHydrated = true;
    if (storage) {
      await storage.setItem(storageKey, JSON.stringify(nextSession));
    }
    if (supabaseAuth && nextSession.refreshToken) {
      const { error } = await supabaseAuth.setSession({
        access_token: nextSession.accessToken,
        refresh_token: nextSession.refreshToken,
      });
      if (error) {
        throw error instanceof Error
          ? error
          : new Error("Failed to synchronize FerrisKey OIDC session into supabase.auth");
      }
    }
    return nextSession;
  };

  const refreshActiveSession = async (
    current: PersistedFerrisKeyMiniProgramSession,
  ): Promise<PersistedFerrisKeyMiniProgramSession | null> => {
    if (!current.refreshToken) return null;
    if (!inflightRefresh) {
      inflightRefresh = (async () => {
        try {
          const refreshed = await oidc.refreshSession(current.refreshToken!);
          return await persistTokens(refreshed, current.user);
        } catch {
          return null;
        } finally {
          inflightRefresh = null;
        }
      })();
    }
    return inflightRefresh;
  };

  const runSignIn = async (
    signInOpts: MiniProgramSignInOptions = {},
  ): Promise<FerrisKeyOidcTokenResponse> => {
    const code =
      signInOpts.code?.trim() || (await requestHostLoginCode(host, signInOpts.timeoutMs ?? 10_000));
    const tokens = await oidc.signInWithWechatMiniProgram({
      code,
      ...(signInOpts.phoneCode ? { phoneCode: signInOpts.phoneCode } : {}),
      ...(signInOpts.encryptedData ? { encryptedData: signInOpts.encryptedData } : {}),
      ...(signInOpts.iv ? { iv: signInOpts.iv } : {}),
      ...(signInOpts.nickname ? { nickname: signInOpts.nickname } : {}),
      ...(signInOpts.avatarUrl ? { avatarUrl: signInOpts.avatarUrl } : {}),
      ...(signInOpts.userInfo ? { userInfo: signInOpts.userInfo } : {}),
    });
    await persistTokens(tokens);
    return tokens;
  };

  return {
    oidc,

    signIn(signInOpts: MiniProgramSignInOptions = {}): Promise<FerrisKeyOidcTokenResponse> {
      const hasCustomPayload = Boolean(
        signInOpts.code ||
          signInOpts.phoneCode ||
          signInOpts.encryptedData ||
          signInOpts.nickname ||
          signInOpts.avatarUrl ||
          signInOpts.userInfo,
      );
      if (hasCustomPayload) {
        return runSignIn(signInOpts);
      }
      if (!inflightSignIn) {
        inflightSignIn = runSignIn(signInOpts).finally(() => {
          inflightSignIn = null;
        });
      }
      return inflightSignIn;
    },

    async getSession(): Promise<PersistedFerrisKeyMiniProgramSession | null> {
      const local = await hydrateFromStorage();
      if (local) return local;
      if (supabaseAuth) {
        const { data } = await supabaseAuth.getSession();
        const s = data?.session;
        if (s?.access_token) {
          const nowSec = Math.floor(Date.now() / 1000);
          return {
            accessToken: s.access_token,
            refreshToken: s.refresh_token ?? null,
            expiresAtSec: s.expires_at ?? decodeJwtExpSeconds(s.access_token) ?? nowSec + 3600,
            user: s.user ?? null,
          };
        }
      }
      return null;
    },

    async getAccessToken(minValiditySeconds = 30): Promise<string | null> {
      const nowSec = Math.floor(Date.now() / 1000);
      const current = await this.getSession();
      if (!current) return null;
      if (current.expiresAtSec - nowSec > Math.max(0, minValiditySeconds)) {
        return current.accessToken;
      }
      const refreshed = await refreshActiveSession(current);
      if (refreshed) return refreshed.accessToken;
      return current.expiresAtSec > nowSec ? current.accessToken : null;
    },

    async ensureSession(ensureOpts: MiniProgramEnsureSessionOptions = {}) {
      const minValidity = Math.max(0, ensureOpts.minValiditySeconds ?? 60);
      const nowSec = Math.floor(Date.now() / 1000);

      if (!ensureOpts.forceReauth) {
        const current = await this.getSession();
        if (current) {
          if (current.expiresAtSec - nowSec > minValidity) {
            return {
              accessToken: current.accessToken,
              refreshToken: current.refreshToken,
              user: current.user,
            };
          }
          const refreshed = await refreshActiveSession(current);
          if (refreshed) {
            return {
              accessToken: refreshed.accessToken,
              refreshToken: refreshed.refreshToken,
              user: refreshed.user,
            };
          }
        }
      }

      const fresh = await this.signIn(ensureOpts);
      return {
        accessToken: fresh.access_token,
        refreshToken: fresh.refresh_token ?? null,
        user: fresh.user ?? null,
      };
    },

    async bindPhoneNumber(
      detailOrPhoneCode: string | MiniProgramPhoneEventDetail,
    ): Promise<FerrisKeyOidcTokenResponse> {
      let phoneCode: string | undefined;
      let encryptedData: string | undefined;
      let iv: string | undefined;

      if (typeof detailOrPhoneCode === "string") {
        phoneCode = detailOrPhoneCode.trim();
      } else if (detailOrPhoneCode && typeof detailOrPhoneCode === "object") {
        const errMsg = detailOrPhoneCode.errMsg ?? "";
        if (errMsg && errMsg.toLowerCase().includes("fail")) {
          throw new SupaCloudApiError(
            `WeChat phone authorization denied by user (${errMsg})`,
            403,
            { code: "WECHAT_PHONE_AUTH_DENIED", errMsg, errno: detailOrPhoneCode.errno },
          );
        }
        phoneCode = detailOrPhoneCode.code?.trim() || undefined;
        encryptedData = detailOrPhoneCode.encryptedData?.trim() || undefined;
        iv = detailOrPhoneCode.iv?.trim() || undefined;
      }

      if (!phoneCode && !(encryptedData && iv)) {
        throw new TypeError(
          "bindPhoneNumber requires a non-empty phoneCode or encryptedData + iv from <button open-type=\"getPhoneNumber\">",
        );
      }

      const wxCode = await requestHostLoginCode(host);
      const tokens = await oidc.bindWechatMiniProgramPhone({
        code: wxCode,
        ...(phoneCode ? { phoneCode } : {}),
        ...(encryptedData ? { encryptedData } : {}),
        ...(iv ? { iv } : {}),
      });
      await persistTokens(tokens);
      return tokens;
    },

    sendSmsOtp(input: SmsOtpSendInput) {
      return oidc.sendSmsOtp(input);
    },

    async signInWithSmsOtp(input: SmsOtpVerifyInput): Promise<FerrisKeyOidcTokenResponse> {
      const tokens = await oidc.verifySmsOtp(input);
      await persistTokens(tokens);
      return tokens;
    },

    getWechatCapabilities() {
      return oidc.getWechatCapabilities();
    },

    checkWechatSession(): Promise<boolean> {
      if (typeof host.checkSession !== "function") {
        return Promise.resolve(false);
      }
      return new Promise<boolean>((resolve) => {
        host.checkSession!({
          success: () => resolve(true),
          fail: () => resolve(false),
        });
      });
    },

    requestSubscribeMessages(
      tmplIds: readonly string[],
    ): Promise<MiniProgramSubscribeMessageResult> {
      if (typeof host.requestSubscribeMessage !== "function") {
        throw new Error("Mini-Program host does not implement requestSubscribeMessage(options)");
      }
      const ids = tmplIds.map((id) => id.trim()).filter(Boolean);
      if (ids.length === 0) {
        return Promise.resolve({ accepted: [], rejected: [], banned: [], raw: {} });
      }
      return new Promise<MiniProgramSubscribeMessageResult>((resolve, reject) => {
        host.requestSubscribeMessage!({
          tmplIds: ids,
          success: (res) => {
            const accepted: string[] = [];
            const rejected: string[] = [];
            const banned: string[] = [];
            const raw: Record<string, string> = {};
            for (const id of ids) {
              const status = typeof res?.[id] === "string" ? res[id]! : "reject";
              raw[id] = status;
              if (status === "accept") accepted.push(id);
              else if (status === "ban") banned.push(id);
              else rejected.push(id);
            }
            resolve({ accepted, rejected, banned, raw });
          },
          fail: (err) => {
            reject(
              new Error(`Mini-Program requestSubscribeMessage failed: ${err?.errMsg ?? "unknown"}`),
            );
          },
        });
      });
    },

    async signOut(): Promise<void> {
      cachedSession = null;
      storageHydrated = true;
      if (storage) {
        await storage.removeItem(storageKey);
      }
      if (supabaseAuth?.signOut) {
        await supabaseAuth.signOut();
      }
    },
  };
}
