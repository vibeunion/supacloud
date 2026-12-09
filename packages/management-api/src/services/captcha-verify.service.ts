import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config";
import { projectRepository } from "../repositories/project.repository";
import { normalizeProjectConfig } from "../utils/project-config";
import { egressProxyService, type EgressProxyService } from "./egress-proxy.service";
import { projectControlSecretsService } from "./project-control-secrets.service";

export type CaptchaProviderKind = "turnstile" | "hcaptcha" | "recaptcha" | "geetest" | "local";

export type CaptchaVerifyInput = {
  provider?: CaptchaProviderKind;
  token: string;
  remote_ip?: string;
  expected_action?: string;
  // Geetest v4 parameters (or JSON-encoded in token)
  captcha_id?: string;
  lot_number?: string;
  captcha_output?: string;
  pass_token?: string;
  gen_time?: string;
};

export type CaptchaVerifyResult = {
  verified: boolean;
  provider: CaptchaProviderKind;
  score?: number;
  action?: string;
  hostname?: string;
  challenge_ts?: string;
  error_codes?: string[];
};

const PROVIDER_ENDPOINTS: Record<Exclude<CaptchaProviderKind, "local" | "geetest">, string> = {
  turnstile: "https://challenges.cloudflare.com/turnstile/v0/siteverify",
  hcaptcha: "https://api.hcaptcha.com/siteverify",
  recaptcha: "https://www.google.com/recaptcha/api/siteverify",
};

export class CaptchaVerifyService {
  private readonly egress: Pick<EgressProxyService, "fetch">;

  constructor(options: { egress?: Pick<EgressProxyService, "fetch"> } = {}) {
    this.egress = options.egress ?? egressProxyService;
  }

  private async resolveProviderAndSecret(
    projectRef: string,
    requestedProvider?: CaptchaProviderKind,
    secretOverride?: string,
  ): Promise<{ provider: CaptchaProviderKind; secret: string | null; siteKey?: string }> {
    if (requestedProvider && (secretOverride !== undefined || requestedProvider === "local")) {
      return { provider: requestedProvider, secret: secretOverride ?? null };
    }
    const project = await projectRepository.findByRef(projectRef).catch(() => null);
    const projectCfg = normalizeProjectConfig(project?.config);
    const authCfg = (projectCfg.auth && typeof projectCfg.auth === "object" && !Array.isArray(projectCfg.auth))
      ? (projectCfg.auth as Record<string, unknown>)
      : {};
    const configuredProvider = typeof authCfg.security_captcha_provider === "string"
      ? authCfg.security_captcha_provider.trim().toLowerCase()
      : "turnstile";

    const provider: CaptchaProviderKind = requestedProvider
      ?? (configuredProvider === "hcaptcha"
        || configuredProvider === "recaptcha"
        || configuredProvider === "geetest"
        || configuredProvider === "local"
        ? configuredProvider
        : "turnstile");

    const siteKey = typeof authCfg.security_captcha_site_key === "string"
      ? authCfg.security_captcha_site_key
      : undefined;

    const secret = await projectControlSecretsService.readValue(projectRef, "captcha", provider).catch(() => null)
      ?? await projectControlSecretsService.readValue(projectRef, "captcha", "secret").catch(() => null)
      ?? await projectControlSecretsService.readValue(projectRef, "captcha", "security_captcha_secret").catch(() => null);

    return { provider, secret, siteKey };
  }

  private verifyLocalToken(token: string, secret: string): CaptchaVerifyResult {
    // Format: <challengeId>.<expiresAtMs>.<hmacHex>
    const parts = token.split(".");
    if (parts.length !== 3) {
      return { verified: false, provider: "local", error_codes: ["invalid-input-response"] };
    }
    const [challengeId, expStr, providedSig] = parts;
    const exp = Number.parseInt(expStr, 10);
    if (!Number.isFinite(exp) || exp < Date.now()) {
      return { verified: false, provider: "local", error_codes: ["timeout-or-duplicate"] };
    }
    const expectedSig = createHmac("sha256", secret)
      .update(`${challengeId}.${expStr}`)
      .digest("hex");
    const a = Buffer.from(providedSig, "utf8");
    const b = Buffer.from(expectedSig, "utf8");
    const matched = a.length === b.length && timingSafeEqual(a, b);
    return {
      verified: matched,
      provider: "local",
      ...(matched ? {} : { error_codes: ["invalid-input-response"] }),
    };
  }

  async verify(
    projectRef: string,
    input: CaptchaVerifyInput,
    secretOverride?: string,
  ): Promise<CaptchaVerifyResult> {
    const resolved = await this.resolveProviderAndSecret(projectRef, input.provider, secretOverride);
    const provider = resolved.provider;
    const secret = secretOverride ?? resolved.secret;

    if (provider === "local") {
      return this.verifyLocalToken(input.token, secret || config.jwtSecret);
    }

    if (!secret) {
      return {
        verified: false,
        provider,
        error_codes: ["missing-input-secret"],
      };
    }

    if (provider === "geetest") {
      let geetestPayload: Record<string, string> = {};
      if (input.lot_number && input.captcha_output && input.pass_token && input.gen_time) {
        geetestPayload = {
          lot_number: input.lot_number,
          captcha_output: input.captcha_output,
          pass_token: input.pass_token,
          gen_time: input.gen_time,
        };
      } else {
        try {
          geetestPayload = JSON.parse(input.token) as Record<string, string>;
        } catch {
          return { verified: false, provider: "geetest", error_codes: ["invalid-input-response"] };
        }
      }
      const captchaId = input.captcha_id ?? geetestPayload.captcha_id ?? resolved.siteKey ?? "";
      if (!captchaId || !geetestPayload.lot_number || !geetestPayload.captcha_output || !geetestPayload.pass_token || !geetestPayload.gen_time) {
        return { verified: false, provider: "geetest", error_codes: ["missing-input-response"] };
      }
      const signToken = createHmac("sha256", secret)
        .update(geetestPayload.lot_number, "utf8")
        .digest("hex");
      const form = new URLSearchParams({
        lot_number: geetestPayload.lot_number,
        captcha_output: geetestPayload.captcha_output,
        pass_token: geetestPayload.pass_token,
        gen_time: geetestPayload.gen_time,
        sign_token: signToken,
      });
      const response = await this.egress.fetch(
        projectRef,
        "captcha",
        `https://gcaptcha4.geetest.com/validate?captcha_id=${encodeURIComponent(captchaId)}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: form.toString(),
        },
      );
      if (!response.ok) {
        return { verified: false, provider: "geetest", error_codes: [`http-${response.status}`] };
      }
      const data = await response.json() as { result?: string; reason?: string };
      const verified = data.result === "success";
      return {
        verified,
        provider: "geetest",
        ...(verified ? {} : { error_codes: [data.reason || "geetest-rejected"] }),
      };
    }

    const endpoint = PROVIDER_ENDPOINTS[provider];
    const form = new URLSearchParams({
      secret,
      response: input.token,
    });
    if (input.remote_ip) {
      form.set("remoteip", input.remote_ip);
    }
    const response = await this.egress.fetch(
      projectRef,
      "captcha",
      endpoint,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form.toString(),
      },
    );
    if (!response.ok) {
      return { verified: false, provider, error_codes: [`http-${response.status}`] };
    }
    const payload = await response.json() as {
      success?: boolean;
      score?: number;
      action?: string;
      hostname?: string;
      challenge_ts?: string;
      "error-codes"?: string[];
    };
    const actionMismatch = Boolean(input.expected_action && payload.action && payload.action !== input.expected_action);
    const verified = payload.success === true && !actionMismatch;
    const errorCodes = actionMismatch
      ? [...(payload["error-codes"] ?? []), "action-mismatch"]
      : payload["error-codes"];
    return {
      verified,
      provider,
      ...(typeof payload.score === "number" ? { score: payload.score } : {}),
      ...(typeof payload.action === "string" ? { action: payload.action } : {}),
      ...(typeof payload.hostname === "string" ? { hostname: payload.hostname } : {}),
      ...(typeof payload.challenge_ts === "string" ? { challenge_ts: payload.challenge_ts } : {}),
      ...(errorCodes && errorCodes.length > 0 ? { error_codes: errorCodes } : {}),
    };
  }
}

export const captchaVerifyService = new CaptchaVerifyService();
