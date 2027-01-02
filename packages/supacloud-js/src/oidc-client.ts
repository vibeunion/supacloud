import { SupaCloudApiError } from "./api-error.js";
import {
  encodeBase64Url,
  encodeUtf8String,
  fillRandomBytes,
  resolveFetchTransport,
  sha256Bytes,
  type FetchTransportLike,
} from "./runtime-compat.js";

type FetchTransport = FetchTransportLike;

export type FerrisKeyDomesticIdpAlias =
  | "wechat_open"
  | "wechat_mp"
  | "alipay"
  | "dingtalk"
  | "wecom"
  | "feishu"
  | (string & {});

export interface SupaCloudFerrisKeyOidcOptions {
  /** Base origin of SupaCloud project API or FerrisKey multi-realm host. */
  baseUrl: string;
  /** FerrisKey realm name (1:1 with SupaCloud `projectRef`). */
  realm: string;
  /** Public PKCE OIDC client ID (defaults to `${realm}-web`). */
  clientId?: string;
  /**
   * When `"realm"` (default), targets FerrisKey `/realms/{realm}/protocol/openid-connect/*` directly.
   * When `"gateway"`, targets SupaCloud `/auth/v1/*` which rewrites to `/realms/{realm}/*` server-side.
   */
  routeStyle?: "realm" | "gateway";
  /** Project publishable key (`sb_publishable_*`) or legacy anon key for `/auth/v1/*` domestic endpoints. */
  apikey?: string;
  /** Custom fetch transport for deterministic testing, SSR, or Mini-Program runtimes (`createMiniProgramFetch`). */
  fetch?: FetchTransport;
}

export interface PkceChallengePair {
  codeVerifier: string;
  codeChallenge: string;
  codeChallengeMethod: "S256";
}

export interface BuildOidcAuthorizeUrlInput {
  redirectUri: string;
  codeChallenge: string;
  state?: string;
  nonce?: string;
  scope?: string;
  /** Optional FerrisKey Abyss identity provider alias (`wechat_open`, `dingtalk`, `alipay`, etc.). */
  identityProviderAlias?: FerrisKeyDomesticIdpAlias;
  loginHint?: string;
}

export interface ExchangeAuthorizationCodeInput {
  code: string;
  redirectUri: string;
  codeVerifier: string;
}

export interface WechatMiniProgramSessionMeta {
  provider: string;
  openid: string;
  unionid?: string | null;
  phone_bound?: boolean;
  legacy_user_matched?: boolean;
  engine?: string;
}

export interface FerrisKeyOidcTokenResponse {
  access_token: string;
  token_type: string;
  expires_in: number;
  refresh_token?: string;
  id_token?: string;
  scope?: string;
  user?: Record<string, unknown>;
  wechat?: WechatMiniProgramSessionMeta;
}

export interface WechatMiniProgramUserInfoInput {
  nickname?: string;
  nickName?: string;
  avatarUrl?: string;
  avatar_url?: string;
}

export interface WechatMiniProgramLoginInput {
  code: string;
  phoneCode?: string;
  encryptedData?: string;
  iv?: string;
  nickname?: string;
  avatarUrl?: string;
  userInfo?: WechatMiniProgramUserInfoInput;
}

export interface WechatMiniProgramPhoneBindInput {
  /** Fresh `wx.login()` JS code identifying the Mini-Program session. */
  code: string;
  /** WeChat `<button open-type="getPhoneNumber">` `detail.code`. */
  phoneCode?: string;
  /** Legacy encrypted phone payload (`detail.encryptedData`). */
  encryptedData?: string;
  /** Legacy AES-128-CBC IV (`detail.iv`). */
  iv?: string;
}

export interface WechatAuthChannelCapability {
  enabled: boolean;
  endpoint: string;
}

export interface WechatAuthCapabilitiesResponse {
  miniprogram: WechatAuthChannelCapability;
  mp: WechatAuthChannelCapability;
  open: WechatAuthChannelCapability;
}

export interface SmsOtpSendInput {
  phone: string;
  createUser?: boolean;
  data?: Record<string, unknown>;
}

export interface SmsOtpVerifyInput {
  phone: string;
  token: string;
}

/**
 * Generates an RFC 7636 PKCE `S256` verifier & challenge pair using Web Crypto CSPRNG + SHA-256,
 * with a pure-JS FIPS 180-4 SHA-256 fallback for Mini-Program JSCore sandboxes lacking `crypto.subtle`.
 */
export async function createPkceChallenge(byteLength = 32): Promise<PkceChallengePair> {
  if (!Number.isInteger(byteLength) || byteLength < 32 || byteLength > 96) {
    throw new RangeError("PKCE verifier entropy byteLength must be between 32 and 96");
  }
  const randomBytes = fillRandomBytes(new Uint8Array(byteLength));
  const codeVerifier = encodeBase64Url(randomBytes);
  const encoded = encodeUtf8String(codeVerifier);
  const digest = await sha256Bytes(encoded);
  const codeChallenge = encodeBase64Url(digest);
  return {
    codeVerifier,
    codeChallenge,
    codeChallengeMethod: "S256",
  };
}

function trimTrailingSlashes(url: string): string {
  return url.trim().replace(/\/+$/, "");
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

async function parseJsonOrThrow(response: Response, label: string): Promise<Record<string, unknown>> {
  const raw = await response.text();
  let parsed: unknown = undefined;
  if (raw) {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = { message: raw };
    }
  }
  if (!response.ok) {
    const rec = isObjectRecord(parsed) ? parsed : {};
    const msg =
      (typeof rec["error_description"] === "string" && rec["error_description"])
      || (typeof rec["message"] === "string" && rec["message"])
      || (typeof rec["error"] === "string" && rec["error"])
      || `${label} failed (${response.status})`;
    throw new SupaCloudApiError(msg, response.status, parsed);
  }
  if (!isObjectRecord(parsed)) {
    throw new SupaCloudApiError(`Invalid ${label} JSON response`, response.status, parsed);
  }
  return parsed;
}

function decodeWechatMeta(raw: unknown): WechatMiniProgramSessionMeta | undefined {
  if (!isObjectRecord(raw)) return undefined;
  const provider = typeof raw["provider"] === "string" ? raw["provider"] : "wechat_miniprogram";
  const openid = typeof raw["openid"] === "string" ? raw["openid"] : "";
  if (!openid) return undefined;
  return {
    provider,
    openid,
    ...(typeof raw["unionid"] === "string" || raw["unionid"] === null
      ? { unionid: raw["unionid"] as string | null }
      : {}),
    ...(typeof raw["phone_bound"] === "boolean" ? { phone_bound: raw["phone_bound"] } : {}),
    ...(typeof raw["legacy_user_matched"] === "boolean"
      ? { legacy_user_matched: raw["legacy_user_matched"] }
      : {}),
    ...(typeof raw["engine"] === "string" ? { engine: raw["engine"] } : {}),
  };
}

function decodeOidcTokenResponse(record: Record<string, unknown>): FerrisKeyOidcTokenResponse {
  const accessToken = record["access_token"];
  if (typeof accessToken !== "string" || !accessToken.trim()) {
    throw new Error("Invalid OIDC token response: missing access_token");
  }
  const tokenType = typeof record["token_type"] === "string" ? record["token_type"] : "Bearer";
  const expiresIn = typeof record["expires_in"] === "number" ? record["expires_in"] : 3600;
  const wechat = decodeWechatMeta(record["wechat"]);
  return {
    access_token: accessToken,
    token_type: tokenType,
    expires_in: expiresIn,
    ...(typeof record["refresh_token"] === "string" ? { refresh_token: record["refresh_token"] } : {}),
    ...(typeof record["id_token"] === "string" ? { id_token: record["id_token"] } : {}),
    ...(typeof record["scope"] === "string" ? { scope: record["scope"] } : {}),
    ...(isObjectRecord(record["user"]) ? { user: record["user"] } : {}),
    ...(wechat ? { wechat } : {}),
  };
}

interface OidcClientState {
  apikey: string | undefined;
  fetch: FetchTransport;
}

const oidcClientStates = new WeakMap<object, OidcClientState>();

function oidcClientState(client: SupaCloudFerrisKeyOidcClient): OidcClientState {
  const state = oidcClientStates.get(client);
  if (!state) throw new TypeError("SupaCloudFerrisKeyOidcClient is not initialized");
  return state;
}

function withApiKey(state: OidcClientState, headers: Record<string, string>): Record<string, string> {
  if (!state.apikey) return headers;
  return { ...headers, apikey: state.apikey };
}

/**
 * Zero-Fork FerrisKey (`v0.10.x`) Multi-Realm OIDC PKCE & Domestic Identity Client.
 */
export class SupaCloudFerrisKeyOidcClient {
  readonly baseUrl: string;
  readonly realm: string;
  readonly clientId: string;
  readonly routeStyle: "realm" | "gateway";

  constructor(options: SupaCloudFerrisKeyOidcOptions) {
    const cleanBase = trimTrailingSlashes(options.baseUrl);
    const cleanRealm = options.realm.trim();
    if (!cleanBase || !cleanRealm) {
      throw new TypeError("SupaCloudFerrisKeyOidcClient requires non-empty baseUrl and realm");
    }
    this.baseUrl = cleanBase;
    this.realm = cleanRealm;
    this.clientId = options.clientId?.trim() || `${cleanRealm}-web`;
    this.routeStyle = options.routeStyle ?? "realm";
    oidcClientStates.set(this, {
      apikey: options.apikey?.trim() || undefined,
      fetch: resolveFetchTransport(options.fetch),
    });
  }

  get issuer(): string {
    return `${this.baseUrl}/realms/${encodeURIComponent(this.realm)}`;
  }

  get openidConfigurationUrl(): string {
    return this.routeStyle === "gateway"
      ? `${this.baseUrl}/auth/v1/.well-known/openid-configuration`
      : `${this.issuer}/.well-known/openid-configuration`;
  }

  get jwksUrl(): string {
    return this.routeStyle === "gateway"
      ? `${this.baseUrl}/auth/v1/.well-known/jwks.json`
      : `${this.issuer}/protocol/openid-connect/certs`;
  }

  get authorizeEndpoint(): string {
    return this.routeStyle === "gateway"
      ? `${this.baseUrl}/auth/v1/oauth/authorize`
      : `${this.issuer}/protocol/openid-connect/auth`;
  }

  get tokenEndpoint(): string {
    return this.routeStyle === "gateway"
      ? `${this.baseUrl}/auth/v1/oauth/token`
      : `${this.issuer}/protocol/openid-connect/token`;
  }

  get userinfoEndpoint(): string {
    return this.routeStyle === "gateway"
      ? `${this.baseUrl}/auth/v1/oauth/userinfo`
      : `${this.issuer}/protocol/openid-connect/userinfo`;
  }

  get logoutEndpoint(): string {
    return this.routeStyle === "gateway"
      ? `${this.baseUrl}/auth/v1/logout`
      : `${this.issuer}/protocol/openid-connect/logout`;
  }

  buildAuthorizeUrl(input: BuildOidcAuthorizeUrlInput): string {
    const url = new URL(this.authorizeEndpoint);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", this.clientId);
    url.searchParams.set("redirect_uri", input.redirectUri);
    url.searchParams.set("scope", input.scope?.trim() || "openid profile email offline_access");
    url.searchParams.set("code_challenge", input.codeChallenge);
    url.searchParams.set("code_challenge_method", "S256");
    if (input.state?.trim()) {
      url.searchParams.set("state", input.state.trim());
    }
    if (input.nonce?.trim()) {
      url.searchParams.set("nonce", input.nonce.trim());
    }
    if (input.loginHint?.trim()) {
      url.searchParams.set("login_hint", input.loginHint.trim());
    }
    if (input.identityProviderAlias?.trim()) {
      url.searchParams.set("kc_idp_hint", input.identityProviderAlias.trim());
    }
    return url.toString();
  }

  buildLogoutUrl(options: { idTokenHint?: string; postLogoutRedirectUri?: string } = {}): string {
    const url = new URL(this.logoutEndpoint);
    url.searchParams.set("client_id", this.clientId);
    if (options.idTokenHint?.trim()) {
      url.searchParams.set("id_token_hint", options.idTokenHint.trim());
    }
    if (options.postLogoutRedirectUri?.trim()) {
      url.searchParams.set("post_logout_redirect_uri", options.postLogoutRedirectUri.trim());
    }
    return url.toString();
  }

  async exchangeAuthorizationCode(
    input: ExchangeAuthorizationCodeInput,
  ): Promise<FerrisKeyOidcTokenResponse> {
    const form = new URLSearchParams();
    form.set("grant_type", "authorization_code");
    form.set("client_id", this.clientId);
    form.set("code", input.code);
    form.set("redirect_uri", input.redirectUri);
    form.set("code_verifier", input.codeVerifier);

    const resp = await oidcClientState(this).fetch(this.tokenEndpoint, {
      method: "POST",
      headers: withApiKey(oidcClientState(this), {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      }),
      body: form.toString(),
    });
    return decodeOidcTokenResponse(await parseJsonOrThrow(resp, "OIDC authorization_code exchange"));
  }

  async refreshSession(refreshToken: string): Promise<FerrisKeyOidcTokenResponse> {
    const form = new URLSearchParams();
    form.set("grant_type", "refresh_token");
    form.set("client_id", this.clientId);
    form.set("refresh_token", refreshToken);

    const resp = await oidcClientState(this).fetch(this.tokenEndpoint, {
      method: "POST",
      headers: withApiKey(oidcClientState(this), {
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
      }),
      body: form.toString(),
    });
    return decodeOidcTokenResponse(await parseJsonOrThrow(resp, "OIDC refresh_token exchange"));
  }

  async getUserInfo(accessToken: string): Promise<Record<string, unknown>> {
    const resp = await oidcClientState(this).fetch(this.userinfoEndpoint, {
      method: "GET",
      headers: withApiKey(oidcClientState(this), {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
      }),
    });
    return parseJsonOrThrow(resp, "OIDC userinfo");
  }

  async getWechatCapabilities(): Promise<WechatAuthCapabilitiesResponse> {
    const resp = await oidcClientState(this).fetch(`${this.baseUrl}/auth/v1/wechat`, {
      method: "GET",
      headers: withApiKey(oidcClientState(this), {
        accept: "application/json",
      }),
    });
    const raw = await parseJsonOrThrow(resp, "WeChat capability discovery");
    const parseChannel = (val: unknown, fallbackEndpoint: string): WechatAuthChannelCapability => {
      if (!isObjectRecord(val)) return { enabled: false, endpoint: fallbackEndpoint };
      return {
        enabled: val["enabled"] === true,
        endpoint: typeof val["endpoint"] === "string" ? val["endpoint"] : fallbackEndpoint,
      };
    };
    return {
      miniprogram: parseChannel(raw["miniprogram"], "/auth/v1/wechat/miniprogram"),
      mp: parseChannel(raw["mp"], "/auth/v1/wechat/mp"),
      open: parseChannel(raw["open"], "/auth/v1/wechat/open"),
    };
  }

  async signInWithWechatMiniProgram(
    input: WechatMiniProgramLoginInput,
  ): Promise<FerrisKeyOidcTokenResponse> {
    const resolvedNickname =
      input.nickname?.trim() ||
      input.userInfo?.nickname?.trim() ||
      input.userInfo?.nickName?.trim() ||
      undefined;
    const resolvedAvatarUrl =
      input.avatarUrl?.trim() ||
      input.userInfo?.avatarUrl?.trim() ||
      input.userInfo?.avatar_url?.trim() ||
      undefined;

    const resp = await oidcClientState(this).fetch(`${this.baseUrl}/auth/v1/wechat/miniprogram`, {
      method: "POST",
      headers: withApiKey(oidcClientState(this), {
        "content-type": "application/json",
        accept: "application/json",
      }),
      body: JSON.stringify({
        code: input.code,
        ...(input.phoneCode ? { phone_code: input.phoneCode } : {}),
        ...(input.encryptedData ? { encrypted_data: input.encryptedData } : {}),
        ...(input.iv ? { iv: input.iv } : {}),
        ...(resolvedNickname ? { nickname: resolvedNickname } : {}),
        ...(resolvedAvatarUrl ? { avatar_url: resolvedAvatarUrl } : {}),
        ...(resolvedNickname || resolvedAvatarUrl
          ? {
              user_info: {
                ...(resolvedNickname ? { nickname: resolvedNickname } : {}),
                ...(resolvedAvatarUrl ? { avatar_url: resolvedAvatarUrl } : {}),
              },
            }
          : {}),
      }),
    });
    return decodeOidcTokenResponse(await parseJsonOrThrow(resp, "WeChat Mini-Program RFC 8693 login"));
  }

  async bindWechatMiniProgramPhone(
    input: WechatMiniProgramPhoneBindInput,
  ): Promise<FerrisKeyOidcTokenResponse> {
    if (!input.phoneCode?.trim() && !(input.encryptedData?.trim() && input.iv?.trim())) {
      throw new TypeError(
        "bindWechatMiniProgramPhone requires either phoneCode or encryptedData + iv",
      );
    }
    return this.signInWithWechatMiniProgram({
      code: input.code,
      ...(input.phoneCode ? { phoneCode: input.phoneCode } : {}),
      ...(input.encryptedData ? { encryptedData: input.encryptedData } : {}),
      ...(input.iv ? { iv: input.iv } : {}),
    });
  }

  async sendSmsOtp(input: SmsOtpSendInput): Promise<{ message_id: string; phone?: string }> {
    const resp = await oidcClientState(this).fetch(`${this.baseUrl}/auth/v1/otp`, {
      method: "POST",
      headers: withApiKey(oidcClientState(this), {
        "content-type": "application/json",
        accept: "application/json",
      }),
      body: JSON.stringify({
        phone: input.phone,
        create_user: input.createUser ?? true,
        ...(input.data ? { data: input.data } : {}),
      }),
    });
    const body = await parseJsonOrThrow(resp, "SMS OTP send");
    return {
      message_id: typeof body["message_id"] === "string" ? body["message_id"] : "",
      ...(typeof body["phone"] === "string" ? { phone: body["phone"] } : {}),
    };
  }

  async verifySmsOtp(input: SmsOtpVerifyInput): Promise<FerrisKeyOidcTokenResponse> {
    const resp = await oidcClientState(this).fetch(`${this.baseUrl}/auth/v1/verify`, {
      method: "POST",
      headers: withApiKey(oidcClientState(this), {
        "content-type": "application/json",
        accept: "application/json",
      }),
      body: JSON.stringify({
        phone: input.phone,
        token: input.token,
        type: "sms",
      }),
    });
    return decodeOidcTokenResponse(await parseJsonOrThrow(resp, "SMS OTP verify"));
  }

}

export function createFerrisKeyOidcClient(
  options: SupaCloudFerrisKeyOidcOptions,
): SupaCloudFerrisKeyOidcClient {
  return new SupaCloudFerrisKeyOidcClient(options);
}
