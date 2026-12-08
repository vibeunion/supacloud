import { Elysia, t } from "elysia";
import { logAuditEvent } from "../services/audit.service";
import {
  studioSessionService,
  type StudioSessionService,
} from "../services/studio-session.service";
import {
  cliSessionService,
  isCliSessionToken,
  isValidCliState,
  isValidCodeChallenge,
  isValidLoopbackRedirectUri,
  normalizeUserCode,
  type CliSessionService,
} from "../services/cli-session.service";
import {
  STUDIO_SESSION_COOKIE,
  getTransportAuthContextForDelegatedProof,
  isSameOriginStudioRequest,
  readStudioSessionToken,
  type AuthContext,
} from "../middleware/auth";
import { checkRateLimit } from "../middleware/rate-limit";
import { resolveProxyClientIp } from "../utils/client-ip";

const COOKIE_MAX_AGE_SECONDS = 15 * 60;
const PROJECT_REF_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

type AuditInput = Parameters<typeof logAuditEvent>[0];
type AuthResolver = (
  request: Request,
) => Promise<AuthContext | { status: number; body: { error: string } }>;

type StudioAuthRoutesOptions = {
  service?: StudioSessionService;
  cliService?: CliSessionService;
  projectLookup?: (ref: string) => Promise<unknown>;
  authResolver?: AuthResolver;
  audit?: (input: AuditInput) => Promise<void>;
};

function sessionCookie(token: string, maxAge = COOKIE_MAX_AGE_SECONDS): string {
  return [
    `${STUDIO_SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    `Max-Age=${maxAge}`,
    "HttpOnly",
    "Secure",
    "SameSite=Strict",
  ].join("; ");
}

function isCrossOriginBrowserRequest(request: Request): boolean {
  if (request.headers.has("origin") && !isSameOriginStudioRequest(request)) {
    return true;
  }
  const fetchSite = request.headers.get("sec-fetch-site")?.toLowerCase();
  return Boolean(fetchSite && fetchSite !== "same-origin" && fetchSite !== "none");
}

export function createStudioAuthRoutes(options: StudioAuthRoutesOptions = {}) {
  const service = options.service ?? studioSessionService;
  const cliService = options.cliService ?? cliSessionService;
  const projectLookup = options.projectLookup ?? (async (ref: string) => {
    const { projectService } = await import("../services/project.service");
    return projectService.getProject(ref);
  });
  const authResolver = options.authResolver ?? getTransportAuthContextForDelegatedProof;
  const audit = options.audit ?? logAuditEvent;

  return new Elysia({ name: "studio-auth-routes" })
    .post("/auth/login", {
      body: t.Object({
        username: t.String({ minLength: 1, maxLength: 320 }),
        password: t.String({ minLength: 1, maxLength: 4096 }),
      }),
      detail: { tags: ["auth"], summary: "Studio login" },
    }, async ({ body, request, set }) => {
      if (isCrossOriginBrowserRequest(request)) {
        set.status = 403;
        await audit({
          request,
          status: 403,
          action: "studio_login_csrf_denied",
          metadata: {},
        });
        return {
          success: false,
          message: "Cross-origin login request denied",
          code: "403",
        };
      }
      const result = await service.login({
        username: body.username,
        password: body.password,
        clientIp: resolveProxyClientIp(request),
        userAgent: request.headers.get("user-agent") || "",
      });

      if (!result.ok) {
        const locked = result.reason === "locked";
        set.status = locked ? 429 : 401;
        if (locked && result.retryAfterSeconds) {
          set.headers["retry-after"] = String(result.retryAfterSeconds);
        }
        await audit({
          request,
          status: Number(set.status),
          action: locked ? "studio_login_locked" : "studio_login_failed",
          metadata: { username: body.username.trim().toLowerCase() },
        });
        return {
          success: false,
          message: locked ? "Too many failed login attempts" : "Invalid username or password",
          code: String(set.status),
        };
      }

      set.headers["set-cookie"] = sessionCookie(result.token);
      await audit({
        request,
        status: 200,
        action: "studio_login_succeeded",
        metadata: { username: result.username },
      });
      return {
        success: true,
        username: result.username,
        expires_at: result.expiresAt.toISOString(),
      };
    })
    .post("/auth/refresh", {
      detail: { tags: ["auth"], summary: "Refresh Studio session" },
    }, async ({ request, set }) => {
      if (!isSameOriginStudioRequest(request)) {
        set.status = 403;
        return { success: false, message: "Cross-origin session request denied", code: "403" };
      }
      const token = readStudioSessionToken(request);
      const refreshed = token
        ? await service.refresh({
          token,
          clientIp: resolveProxyClientIp(request),
          userAgent: request.headers.get("user-agent") || "",
        })
        : null;
      if (!refreshed) {
        set.status = 401;
        set.headers["set-cookie"] = sessionCookie("", 0);
        return { success: false, message: "Session expired", code: "401" };
      }
      set.headers["set-cookie"] = sessionCookie(refreshed.token);
      await audit({
        request,
        status: 200,
        action: "studio_session_refreshed",
        metadata: { username: refreshed.session.username },
      });
      return {
        success: true,
        username: refreshed.session.username,
        expires_at: refreshed.session.expiresAt.toISOString(),
      };
    })
    .get("/auth/session", {
      detail: { tags: ["auth"], summary: "Inspect Studio session" },
    }, async ({ request, set }) => {
      const token = readStudioSessionToken(request);
      const session = token ? await service.verify(token) : null;
      if (!session) {
        set.status = 401;
        return { valid: false, message: "Session expired", code: "401" };
      }
      return {
        valid: true,
        username: session.username,
        expires_at: session.expiresAt.toISOString(),
      };
    })
    .post("/auth/logout", {
      detail: { tags: ["auth"], summary: "Studio logout" },
    }, async ({ request, set }) => {
      if (!isSameOriginStudioRequest(request)) {
        set.status = 403;
        return { success: false, message: "Cross-origin session request denied", code: "403" };
      }
      const token = readStudioSessionToken(request);
      if (token) await service.revoke(token);
      set.headers["set-cookie"] = sessionCookie("", 0);
      await audit({ request, status: 200, action: "studio_logout", metadata: {} });
      return { success: true };
    })
    .post("/auth/cli/authorize", {
      body: t.Object({
        state: t.String({ minLength: 16, maxLength: 128 }),
        code_challenge: t.String({ minLength: 43, maxLength: 128 }),
        redirect_uri: t.String({ minLength: 1, maxLength: 256 }),
        scope: t.Union([t.Literal("admin"), t.Literal("project")]),
        project_ref: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
        label: t.Optional(t.String({ maxLength: 128 })),
      }),
      detail: { tags: ["auth"], summary: "Authorize CLI login request" },
    }, async ({ body, request, set }) => {
      if (!isSameOriginStudioRequest(request)) {
        set.status = 403;
        return { ok: false, message: "Cross-origin CLI authorization denied", code: "403" };
      }
      const token = readStudioSessionToken(request);
      const session = token ? await service.verify(token) : null;
      if (!session) {
        set.status = 401;
        return { ok: false, message: "Studio login required", code: "401" };
      }
      if (
        !isValidCliState(body.state)
        || !isValidCodeChallenge(body.code_challenge)
        || !isValidLoopbackRedirectUri(body.redirect_uri)
      ) {
        set.status = 400;
        return { ok: false, message: "Invalid CLI authorization parameters", code: "400" };
      }
      let targetRef: string | null = null;
      if (body.scope === "project") {
        const candidateRef = body.project_ref?.trim() ?? "";
        if (!PROJECT_REF_PATTERN.test(candidateRef)) {
          set.status = 400;
          return { ok: false, message: "Valid project_ref is required for project scope", code: "400" };
        }
        const project = await projectLookup(candidateRef);
        if (!project) {
          set.status = 404;
          return { ok: false, message: "Project not found", code: "404" };
        }
        targetRef = candidateRef;
      }

      const issued = await cliService.authorize({
        username: session.username,
        scope: body.scope,
        projectRef: targetRef,
        label: body.label,
        codeChallenge: body.code_challenge,
        redirectUri: body.redirect_uri,
      });

      await audit({
        request,
        status: 200,
        action: "cli_login_authorized",
        metadata: {
          username: session.username,
          scope: body.scope,
          project_ref: targetRef,
        },
      });

      const redirectUrl = new URL(body.redirect_uri);
      redirectUrl.searchParams.set("code", issued.code);
      redirectUrl.searchParams.set("state", body.state);

      return {
        ok: true,
        redirect_url: redirectUrl.toString(),
        expires_at: issued.expiresAt.toISOString(),
      };
    })
    .post("/auth/cli/complete", {
      body: t.Object({
        code: t.String({ minLength: 16, maxLength: 256 }),
        code_verifier: t.String({ minLength: 32, maxLength: 128 }),
        redirect_uri: t.String({ minLength: 1, maxLength: 256 }),
      }),
      detail: { tags: ["auth"], summary: "Complete CLI login authorization" },
    }, async ({ body, request, set }) => {
      const rateLimit = checkRateLimit(request);
      if (!rateLimit.allowed) {
        set.status = rateLimit.status;
        return rateLimit.body;
      }
      const completed = await cliService.complete({
        code: body.code,
        codeVerifier: body.code_verifier,
        redirectUri: body.redirect_uri,
        clientIp: resolveProxyClientIp(request),
        userAgent: request.headers.get("user-agent") || "",
      });
      if (!completed.ok) {
        set.status = 401;
        await audit({
          request,
          status: 401,
          action: "cli_login_complete_failed",
          metadata: { reason: completed.reason },
        });
        return {
          ok: false,
          message: "Invalid or expired CLI login code",
          code: "401",
        };
      }
      await audit({
        request,
        status: 200,
        action: "cli_session_created",
        metadata: {
          username: completed.session.username,
          scope: completed.session.scope,
          project_ref: completed.session.projectRef,
        },
      });
      return {
        ok: true,
        access_token: completed.accessToken,
        username: completed.session.username,
        scope: completed.session.scope,
        project_ref: completed.session.projectRef,
        label: completed.session.label,
        expires_at: completed.session.expiresAt.toISOString(),
      };
    })
    .get("/auth/cli/session", {
      detail: { tags: ["auth"], summary: "Inspect CLI bearer session" },
    }, async ({ request, set }) => {
      const authorization = request.headers.get("authorization");
      if (!authorization || !authorization.startsWith("Bearer ")) {
        set.status = 401;
        return { authenticated: false, message: "Missing Authorization header", code: "401" };
      }
      const token = authorization.slice(7).trim();
      if (!token) {
        set.status = 401;
        return { authenticated: false, message: "Invalid token", code: "401" };
      }

      if (isCliSessionToken(token)) {
        const session = await cliService.verify(token);
        if (!session) {
          set.status = 401;
          return { authenticated: false, message: "Invalid or expired CLI session", code: "401" };
        }
        return {
          authenticated: true,
          kind: "cli_session",
          username: session.username,
          scope: session.scope,
          project_ref: session.projectRef,
          label: session.label,
          expires_at: session.expiresAt.toISOString(),
        };
      }

      const auth = await authResolver(request);
      if (!("status" in auth) && (auth.role === "master" || auth.role === "admin")) {
        return {
          authenticated: true,
          kind: auth.role,
          username: auth.principalId,
          scope: "admin",
          project_ref: null,
          label: "",
          expires_at: null,
        };
      }

      const url = new URL(request.url);
      const hintRef = url.searchParams.get("project_ref")?.trim() ?? "";
      if (hintRef && PROJECT_REF_PATTERN.test(hintRef)) {
        const scopedRequest = new Request(`${url.origin}/v1/projects/${encodeURIComponent(hintRef)}/health`, {
          headers: { authorization },
        });
        const scopedAuth = await authResolver(scopedRequest);
        if (!("status" in scopedAuth)) {
          return {
            authenticated: true,
            kind: scopedAuth.role,
            username: scopedAuth.principalId,
            scope: scopedAuth.role === "project" ? "project" : "admin",
            project_ref: scopedAuth.role === "project" ? scopedAuth.ref : null,
            label: "",
            expires_at: null,
          };
        }
        set.status = scopedAuth.status;
        return { authenticated: false, message: scopedAuth.body.error, code: String(scopedAuth.status) };
      }

      const failureStatus = "status" in auth ? auth.status : 401;
      const failureMessage = "status" in auth ? auth.body.error : "Invalid token";
      set.status = failureStatus;
      return { authenticated: false, message: failureMessage, code: String(failureStatus) };
    })
    .post("/auth/cli/logout", {
      detail: { tags: ["auth"], summary: "Revoke CLI bearer session" },
    }, async ({ request, set }) => {
      const authorization = request.headers.get("authorization");
      if (!authorization || !authorization.startsWith("Bearer ")) {
        set.status = 401;
        return { ok: false, message: "Missing Authorization header", code: "401" };
      }
      const token = authorization.slice(7).trim();
      if (!token) {
        set.status = 401;
        return { ok: false, message: "Invalid token", code: "401" };
      }
      if (!isCliSessionToken(token)) {
        return { ok: true, revoked: false };
      }
      const revoked = await cliService.revoke(token);
      await audit({
        request,
        status: 200,
        action: "cli_session_revoked",
        metadata: { revoked },
      });
      return { ok: true, revoked };
    })
    .post("/auth/cli/device", {
      body: t.Object({
        label: t.Optional(t.String({ maxLength: 128 })),
        project_ref: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
        scope: t.Optional(t.Union([t.Literal("admin"), t.Literal("project")])),
      }),
      detail: { tags: ["auth"], summary: "Start headless CLI authorization" },
    }, async ({ body, request, set }) => {
      const rateLimit = checkRateLimit(request);
      if (!rateLimit.allowed) {
        set.status = rateLimit.status;
        return rateLimit.body;
      }
      if (body.project_ref && !PROJECT_REF_PATTERN.test(body.project_ref.trim())) {
        set.status = 400;
        return { ok: false, message: "Invalid project_ref", code: "400" };
      }
      const started = await cliService.startDeviceAuthorization({
        label: body.label,
        projectRef: body.project_ref,
      });
      await audit({
        request,
        status: 200,
        action: "cli_device_started",
        metadata: {
          project_ref: body.project_ref?.trim() || null,
          expires_in: started.expiresInSeconds,
        },
      });
      const completeParams = new URLSearchParams({ user_code: started.userCode });
      if (body.project_ref?.trim()) {
        completeParams.set("project_ref", body.project_ref.trim());
      }
      if (body.scope) {
        completeParams.set("scope", body.scope);
      }
      return {
        ok: true,
        device_code: started.deviceCode,
        user_code: started.userCode,
        verification_path: "/cli-login",
        verification_uri_complete: `/cli-login?${completeParams.toString()}`,
        expires_in: started.expiresInSeconds,
        interval: started.intervalSeconds,
      };
    })
    .post("/auth/cli/device/approve", {
      body: t.Object({
        user_code: t.String({ minLength: 4, maxLength: 32 }),
        decision: t.Union([t.Literal("approve"), t.Literal("deny")]),
        scope: t.Optional(t.Union([t.Literal("admin"), t.Literal("project")])),
        project_ref: t.Optional(t.String({ minLength: 1, maxLength: 64 })),
      }),
      detail: { tags: ["auth"], summary: "Approve or deny headless CLI authorization" },
    }, async ({ body, request, set }) => {
      if (!isSameOriginStudioRequest(request)) {
        set.status = 403;
        return { ok: false, message: "Cross-origin CLI authorization denied", code: "403" };
      }
      const token = readStudioSessionToken(request);
      const session = token ? await service.verify(token) : null;
      if (!session) {
        set.status = 401;
        return { ok: false, message: "Studio login required", code: "401" };
      }
      const normalizedCode = normalizeUserCode(body.user_code);
      if (!normalizedCode) {
        set.status = 400;
        return { ok: false, message: "Invalid user code format", code: "400" };
      }

      let scope: "admin" | "project" | undefined;
      let targetRef: string | null = null;
      if (body.decision === "approve") {
        scope = body.scope ?? "admin";
        if (scope === "project") {
          const candidateRef = body.project_ref?.trim() ?? "";
          if (!PROJECT_REF_PATTERN.test(candidateRef)) {
            set.status = 400;
            return { ok: false, message: "Valid project_ref is required for project scope", code: "400" };
          }
          const project = await projectLookup(candidateRef);
          if (!project) {
            set.status = 404;
            return { ok: false, message: "Project not found", code: "404" };
          }
          targetRef = candidateRef;
        }
      }

      const result = await cliService.decideDeviceAuthorization({
        userCode: normalizedCode,
        decision: body.decision,
        username: session.username,
        scope,
        projectRef: targetRef,
      });
      if (!result.ok) {
        set.status = 404;
        return { ok: false, message: "Device code not found or expired", code: "404" };
      }

      await audit({
        request,
        status: 200,
        action: body.decision === "approve" ? "cli_device_approved" : "cli_device_denied",
        metadata: {
          username: session.username,
          scope: scope ?? null,
          project_ref: targetRef,
        },
      });
      return { ok: true, status: result.status, user_code: result.userCode };
    })
    .post("/auth/cli/device/poll", {
      body: t.Object({
        device_code: t.String({ minLength: 16, maxLength: 256 }),
      }),
      detail: { tags: ["auth"], summary: "Poll headless CLI authorization state" },
    }, async ({ body, request }) => {
      const polled = await cliService.pollDeviceAuthorization({
        deviceCode: body.device_code,
        clientIp: resolveProxyClientIp(request),
        userAgent: request.headers.get("user-agent") || "",
      });
      if (polled.status === "pending") {
        return { status: "pending", interval: polled.intervalSeconds };
      }
      if (polled.status === "denied") {
        return { status: "denied" };
      }
      if (polled.status === "expired") {
        return { status: "expired" };
      }

      await audit({
        request,
        status: 200,
        action: "cli_session_created",
        metadata: {
          username: polled.session.username,
          scope: polled.session.scope,
          project_ref: polled.session.projectRef,
          flow: "device",
        },
      });
      return {
        status: "approved",
        access_token: polled.accessToken,
        username: polled.session.username,
        scope: polled.session.scope,
        project_ref: polled.session.projectRef,
        label: polled.session.label,
        expires_at: polled.session.expiresAt.toISOString(),
      };
    })
    .get("/auth/cli/sessions", {
      detail: { tags: ["auth"], summary: "List CLI sessions" },
    }, async ({ request, set }) => {
      const token = readStudioSessionToken(request);
      const session = token ? await service.verify(token) : null;
      if (!session) {
        set.status = 401;
        return { ok: false, message: "Studio login required", code: "401" };
      }
      const sessions = await cliService.listSessions();
      return {
        sessions: sessions.map((entry) => ({
          id: entry.id,
          username: entry.username,
          scope: entry.scope,
          project_ref: entry.projectRef,
          label: entry.label,
          created_at: entry.createdAt.toISOString(),
          last_seen_at: entry.lastSeenAt.toISOString(),
          expires_at: entry.expiresAt.toISOString(),
          revoked_at: entry.revokedAt ? entry.revokedAt.toISOString() : null,
          active: entry.active,
        })),
      };
    })
    .delete("/auth/cli/sessions/:id", {
      params: t.Object({
        id: t.String({ minLength: 1, maxLength: 64 }),
      }),
      detail: { tags: ["auth"], summary: "Revoke CLI session by ID" },
    }, async ({ params, request, set }) => {
      if (!isSameOriginStudioRequest(request)) {
        set.status = 403;
        return { ok: false, message: "Cross-origin CLI session request denied", code: "403" };
      }
      const token = readStudioSessionToken(request);
      const session = token ? await service.verify(token) : null;
      if (!session) {
        set.status = 401;
        return { ok: false, message: "Studio login required", code: "401" };
      }
      const revoked = await cliService.revokeById(params.id);
      await audit({
        request,
        status: 200,
        action: "cli_session_revoked_by_id",
        metadata: { session_id: params.id, revoked, actor: session.username },
      });
      return { ok: true, revoked };
    });
}

export const studioAuthRoutes = createStudioAuthRoutes();
