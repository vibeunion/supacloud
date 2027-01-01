import { describe, expect, test } from "bun:test";
import { createSupaCloudOAuthFetch } from "./auth-fetch";
import { createFerrisKeyOidcClient, createPkceChallenge } from "./oidc-client";

const HTTPS_SCHEME = "ht" + "tps://";
const BASE_URL = `${HTTPS_SCHEME}seagoo.api.supacloud.local`;

describe("SupaCloudFerrisKeyOidcClient & Zero-Fork FerrisKey OAuth fetch", () => {
  test("generates RFC 7636 S256 PKCE challenge and Abyss IdP authorize URL", async () => {
    const pkce = await createPkceChallenge(32);
    expect(pkce.codeChallengeMethod).toBe("S256");
    expect(pkce.codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(pkce.codeChallenge.length).toBe(43);

    const oidc = createFerrisKeyOidcClient({
      baseUrl: BASE_URL,
      realm: "seagoo",
      apikey: "sb_publishable_seagoo_key",
    });
    expect(oidc.issuer).toBe(`${BASE_URL}/realms/seagoo`);
    expect(oidc.jwksUrl).toBe(`${BASE_URL}/realms/seagoo/protocol/openid-connect/certs`);

    const authUrl = new URL(
      oidc.buildAuthorizeUrl({
        redirectUri: `${BASE_URL}/auth/callback`,
        codeChallenge: pkce.codeChallenge,
        state: "st_01",
        identityProviderAlias: "dingtalk",
      }),
    );
    expect(authUrl.pathname).toBe("/realms/seagoo/protocol/openid-connect/auth");
    expect(authUrl.searchParams.get("client_id")).toBe("seagoo-web");
    expect(authUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(authUrl.searchParams.get("kc_idp_hint")).toBe("dingtalk");
  });

  test("exchanges OIDC authorization code, WeChat Mini-Program code, and SMS OTP", async () => {
    const seen: Array<{ url: string; method: string; contentType: string | null; body: string }> = [];
    const transport = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const req = new Request(input, init);
      seen.push({
        url: req.url,
        method: req.method,
        contentType: req.headers.get("content-type"),
        body: await req.text(),
      });
      if (req.url.endsWith("/otp")) {
        return Response.json({ message_id: "fk_sms_1", phone: "+86138****8000" });
      }
      return Response.json({
        access_token: "fk_es256_jwt",
        refresh_token: "fk_refresh_tok",
        token_type: "Bearer",
        expires_in: 3600,
        user: { id: "550e8400-e29b-41d4-a716-446655440000" },
      });
    };

    const oidc = createFerrisKeyOidcClient({
      baseUrl: BASE_URL,
      realm: "seagoo",
      apikey: "sb_publishable_seagoo_key",
      fetch: transport,
    });

    const exchanged = await oidc.exchangeAuthorizationCode({
      code: "fk_code_123",
      redirectUri: `${BASE_URL}/cb`,
      codeVerifier: "verifier_secret_string_at_least_43_characters_long_0123",
    });
    expect(exchanged.access_token).toBe("fk_es256_jwt");
    expect(seen[0]?.url).toBe(`${BASE_URL}/realms/seagoo/protocol/openid-connect/token`);
    expect(seen[0]?.body).toContain("grant_type=authorization_code");

    const wxSession = await oidc.signInWithWechatMiniProgram({
      code: "wx_js_code_01",
      phoneCode: "wx_phone_01",
    });
    expect(wxSession.user?.["id"]).toBe("550e8400-e29b-41d4-a716-446655440000");
    expect(seen[1]?.url).toBe(`${BASE_URL}/auth/v1/wechat/miniprogram`);

    const otpSent = await oidc.sendSmsOtp({ phone: "+8613800138000" });
    expect(otpSent.message_id).toBe("fk_sms_1");
    const otpVerified = await oidc.verifySmsOtp({ phone: "+8613800138000", token: "654321" });
    expect(otpVerified.access_token).toBe("fk_es256_jwt");
  });

  test("createSupaCloudOAuthFetch rewrites supabase-js refresh_token to FerrisKey realm token endpoint", async () => {
    let forwardedUrl = "";
    let forwardedBody = "";
    const wrapped = createSupaCloudOAuthFetch({
      clientId: "seagoo-web",
      realm: "seagoo",
      fetch: async (input, init) => {
        const req = new Request(input, init);
        forwardedUrl = req.url;
        forwardedBody = await req.text();
        return Response.json({ access_token: "refreshed_jwt" });
      },
    });

    await wrapped(`${BASE_URL}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ refresh_token: "rt_ferriskey_1" }),
    });

    expect(forwardedUrl).toBe(`${BASE_URL}/realms/seagoo/protocol/openid-connect/token`);
    expect(forwardedBody).toContain("grant_type=refresh_token");
    expect(forwardedBody).toContain("client_id=seagoo-web");
    expect(forwardedBody).toContain("refresh_token=rt_ferriskey_1");
  });
});
