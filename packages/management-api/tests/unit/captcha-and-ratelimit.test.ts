import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { AppRateLimitService, buildRateLimitHeaders } from "../../src/services/app-ratelimit.service";
import { CaptchaVerifyService } from "../../src/services/captcha-verify.service";

describe("App Identity Rate Limiting & Captcha Verification", () => {
  test("AppRateLimitService enforces tenant-postgres atomic counters & limits and builds HTTP headers", async () => {
    const rateLimits = new Map<string, number>();
    const counters = new Map<string, number>();

    const mockDb = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const query = strings.join("?").replaceAll(/\s+/g, " ").trim();
        if (query.includes("INSERT INTO public.supacloud_app_ratelimit")) {
          const key = String(values[0]);
          const cost = Number(values[1]);
          const expiresAt = values[3] as Date;
          const next = (rateLimits.get(key) ?? 0) + cost;
          rateLimits.set(key, next);
          return [{ count: next, expires_at: expiresAt }];
        }
        if (query.includes("INSERT INTO public.supacloud_app_counters")) {
          const key = String(values[0]);
          const delta = Number(values[1]);
          const next = (counters.get(key) ?? 0) + delta;
          counters.set(key, next);
          return [{ value: next }];
        }
        if (query.includes("SELECT value FROM public.supacloud_app_counters")) {
          const val = counters.get(String(values[0]));
          return val !== undefined ? [{ value: val }] : [];
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const service = new AppRateLimitService();
    const first = await service.check("proj_1", { key: "user:u_1:ai", limit: 2, window_ms: 60_000 }, mockDb);
    expect(first.allowed).toBe(true);
    expect(first.remaining).toBe(1);
    expect(first.backend).toBe("tenant-postgres");

    const second = await service.check("proj_1", { key: "user:u_1:ai", limit: 2, window_ms: 60_000 }, mockDb);
    expect(second.allowed).toBe(true);
    expect(second.remaining).toBe(0);

    const third = await service.check("proj_1", { key: "user:u_1:ai", limit: 2, window_ms: 60_000 }, mockDb);
    expect(third.allowed).toBe(false);
    expect(third.remaining).toBe(0);
    const headers = buildRateLimitHeaders(third);
    expect(headers["X-RateLimit-Limit"]).toBe("2");
    expect(headers["X-RateLimit-Remaining"]).toBe("0");
    expect(Number(headers["Retry-After"])).toBeGreaterThanOrEqual(1);

    const inc = await service.counter("proj_1", { op: "incr", key: "quota:u_1", amount: 3 }, mockDb);
    expect(inc.value).toBe(3);
    const got = await service.counter("proj_1", { op: "get", key: "quota:u_1" }, mockDb);
    expect(got.value).toBe(3);
  });

  test("CaptchaVerifyService supports Turnstile, hCaptcha, Geetest v4 HMAC, and Local signed challenges", async () => {
    const calls: Array<{ url: string; body: string }> = [];
    const captcha = new CaptchaVerifyService({
      egress: {
        fetch: async (_ref, _channel, url, init) => {
          const body = String(init?.body ?? "");
          calls.push({ url, body });
          if (url.includes("geetest.com")) {
            return Response.json({ result: "success" });
          }
          return Response.json({
            success: true,
            score: 0.9,
            action: "login",
            hostname: "app.example.com",
          });
        },
      },
    });

    const turnstile = await captcha.verify("proj_1", {
      provider: "turnstile",
      token: "cf-tok-1",
      remote_ip: "203.0.113.10",
    }, "turnstile-secret");
    expect(turnstile.verified).toBe(true);
    expect(turnstile.provider).toBe("turnstile");

    const actionMismatch = await captcha.verify("proj_1", {
      provider: "recaptcha",
      token: "re-tok-1",
      expected_action: "checkout",
    }, "recaptcha-secret");
    expect(actionMismatch.verified).toBe(false);
    expect(actionMismatch.error_codes).toContain("action-mismatch");

    const geetest = await captcha.verify("proj_1", {
      provider: "geetest",
      token: "unused",
      captcha_id: "gt-id-1",
      lot_number: "lot-123",
      captcha_output: "out-1",
      pass_token: "pass-1",
      gen_time: "1700000000",
    }, "gt-key-secret");
    expect(geetest.verified).toBe(true);
    const expectedSign = createHmac("sha256", "gt-key-secret").update("lot-123").digest("hex");
    expect(calls.at(-1)?.body).toContain(`sign_token=${expectedSign}`);

    const exp = String(Date.now() + 60_000);
    const sig = createHmac("sha256", "local-secret").update(`ch-1.${exp}`).digest("hex");
    const localOk = await captcha.verify("proj_1", {
      provider: "local",
      token: `ch-1.${exp}.${sig}`,
    }, "local-secret");
    expect(localOk.verified).toBe(true);
  });
});
