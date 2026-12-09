import { Elysia, status, t } from "elysia";
import { getAuthContext, requireProjectOrAdminAuth } from "../middleware/auth";
import { projectRepository } from "../repositories/project.repository";
import {
  appRateLimitService,
  buildRateLimitHeaders,
  type AppCounterOp,
  type RateLimitAlgorithm,
} from "../services/app-ratelimit.service";
import {
  captchaVerifyService,
  type CaptchaProviderKind,
} from "../services/captcha-verify.service";

export const projectRatelimitRoutes = new Elysia({ prefix: "/v1/projects/:ref" })
  .post(
    "/ratelimit/check",
    {
      params: t.Object({ ref: t.String() }),
      body: t.Object({
        algorithm: t.Optional(t.Union([
          t.Literal("fixed_window"),
          t.Literal("sliding_window"),
          t.Literal("token_bucket"),
        ])),
        key: t.String({ minLength: 1, maxLength: 512 }),
        limit: t.Optional(t.Integer({ minimum: 1, maximum: 1_000_000 })),
        window_ms: t.Optional(t.Integer({ minimum: 100, maximum: 86_400_000 * 30 })),
        cost: t.Optional(t.Integer({ minimum: 1, maximum: 10_000 })),
        capacity: t.Optional(t.Integer({ minimum: 1, maximum: 1_000_000 })),
        refill_tokens: t.Optional(t.Integer({ minimum: 1, maximum: 1_000_000 })),
        refill_interval_ms: t.Optional(t.Integer({ minimum: 100, maximum: 86_400_000 })),
      }),
      detail: { tags: ["projects", "ratelimit"], summary: "Check/consume an application identity rate limit or quota" },
    },
    async ({ params, body, request, set }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const project = await projectRepository.findByRef(params.ref);
      if (!project) return status(404, { code: "NOT_FOUND", message: "Project not found" });
      const result = await appRateLimitService.check(params.ref, {
        algorithm: body.algorithm as RateLimitAlgorithm | undefined,
        key: body.key,
        limit: body.limit,
        window_ms: body.window_ms,
        cost: body.cost,
        capacity: body.capacity,
        refill_tokens: body.refill_tokens,
        refill_interval_ms: body.refill_interval_ms,
      });
      const headers = buildRateLimitHeaders(result);
      for (const [k, v] of Object.entries(headers)) {
        set.headers[k] = v;
      }
      return result;
    },
  )
  .post(
    "/ratelimit/counter",
    {
      params: t.Object({ ref: t.String() }),
      body: t.Object({
        op: t.Union([
          t.Literal("get"),
          t.Literal("set"),
          t.Literal("incr"),
          t.Literal("decr"),
          t.Literal("delete"),
        ]),
        key: t.String({ minLength: 1, maxLength: 512 }),
        value: t.Optional(t.Number()),
        amount: t.Optional(t.Integer({ minimum: 1, maximum: 1_000_000 })),
        ttl_ms: t.Optional(t.Union([t.Integer({ minimum: 0 }), t.Null()])),
      }),
      detail: { tags: ["projects", "ratelimit"], summary: "Atomic quota counter primitive" },
    },
    async ({ params, body, request }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const project = await projectRepository.findByRef(params.ref);
      if (!project) return status(404, { code: "NOT_FOUND", message: "Project not found" });
      return appRateLimitService.counter(params.ref, {
        op: body.op as AppCounterOp,
        key: body.key,
        value: body.value,
        amount: body.amount,
        ttl_ms: body.ttl_ms,
      });
    },
  )
  .post(
    "/captcha/verify",
    {
      params: t.Object({ ref: t.String() }),
      body: t.Object({
        provider: t.Optional(t.Union([
          t.Literal("turnstile"),
          t.Literal("hcaptcha"),
          t.Literal("recaptcha"),
          t.Literal("geetest"),
          t.Literal("local"),
        ])),
        token: t.String({ minLength: 1, maxLength: 8192 }),
        remote_ip: t.Optional(t.String({ maxLength: 64 })),
        expected_action: t.Optional(t.String({ maxLength: 128 })),
        captcha_id: t.Optional(t.String({ maxLength: 128 })),
        lot_number: t.Optional(t.String({ maxLength: 256 })),
        captcha_output: t.Optional(t.String({ maxLength: 2048 })),
        pass_token: t.Optional(t.String({ maxLength: 2048 })),
        gen_time: t.Optional(t.String({ maxLength: 64 })),
      }),
      detail: { tags: ["projects", "captcha"], summary: "Verify a human-challenge token (Turnstile/hCaptcha/Geetest/reCAPTCHA/local)" },
    },
    async ({ params, body, request }) => {
      const authError = await requireProjectOrAdminAuth(request, params.ref);
      if (authError) return status(authError.status, authError.body);
      const project = await projectRepository.findByRef(params.ref);
      if (!project) return status(404, { code: "NOT_FOUND", message: "Project not found" });
      return captchaVerifyService.verify(params.ref, {
        provider: body.provider as CaptchaProviderKind | undefined,
        token: body.token,
        remote_ip: body.remote_ip,
        expected_action: body.expected_action,
        captcha_id: body.captcha_id,
        lot_number: body.lot_number,
        captcha_output: body.captcha_output,
        pass_token: body.pass_token,
        gen_time: body.gen_time,
      });
    },
  )
  .post(
    "/internal/captcha/verify",
    {
      params: t.Object({ ref: t.String() }),
      body: t.Object({
        provider: t.Optional(t.Union([
          t.Literal("turnstile"),
          t.Literal("hcaptcha"),
          t.Literal("recaptcha"),
          t.Literal("geetest"),
          t.Literal("local"),
        ])),
        token: t.String({ minLength: 1, maxLength: 8192 }),
        remote_ip: t.Optional(t.String({ maxLength: 64 })),
        expected_action: t.Optional(t.String({ maxLength: 128 })),
      }),
      detail: { tags: ["projects", "captcha"], summary: "Internal Edge Runtime Captcha verification endpoint" },
    },
    async ({ params, body, request }) => {
      const auth = await getAuthContext(request);
      if ("status" in auth) return status(auth.status, auth.body);
      if (auth.role !== "master") {
        return status(403, { code: "FORBIDDEN", message: "Master token required" });
      }
      return captchaVerifyService.verify(params.ref, {
        provider: body.provider as CaptchaProviderKind | undefined,
        token: body.token,
        remote_ip: body.remote_ip,
        expected_action: body.expected_action,
      });
    },
  );
