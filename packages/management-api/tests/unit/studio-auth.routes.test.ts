import { describe, expect, test } from "bun:test";
import { createStudioAuthRoutes } from "../../src/routes/studio-auth";
import type { StudioSessionService } from "../../src/services/studio-session.service";
import {
  computePkceChallenge,
  createCliSessionService,
  type CliSessionService,
} from "../../src/services/cli-session.service";
import type { CliSessionRepository } from "../../src/repositories/cli-session.repository";

describe("Studio auth routes", () => {
  test("login sets a secure HttpOnly opaque-session cookie without returning the token", async () => {
    const service: StudioSessionService = {
      login: async () => ({
        ok: true,
        token: "raw-session-token",
        username: "admin",
        expiresAt: new Date("2026-07-11T00:15:00.000Z"),
      }),
      verify: async () => null,
      refresh: async () => null,
      revoke: async () => false,
    };
    const app = createStudioAuthRoutes({
      service,
      audit: async () => undefined,
    });

    const response = await app.handle(new Request("https://console.example.com/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-real-ip": "203.0.113.10",
      },
      body: JSON.stringify({ username: "admin", password: "correct-password" }),
    }));

    expect(response.status).toBe(200);
    const cookie = response.headers.get("set-cookie") || "";
    expect(cookie).toContain("__Host-supacloud_session=raw-session-token");
    expect(cookie).toContain("HttpOnly");
    expect(cookie).toContain("Secure");
    expect(cookie).toContain("SameSite=Strict");
    expect(cookie).toContain("Max-Age=900");
    const body = await response.json() as Record<string, unknown>;
    expect(body.token).toBeUndefined();
    expect(body).toMatchObject({ success: true, username: "admin" });
  });

  test("refresh rejects a cross-origin cookie request before rotating the session", async () => {
    let refreshCalls = 0;
    const service: StudioSessionService = {
      login: async () => ({ ok: false, reason: "invalid_credentials" }),
      verify: async () => null,
      refresh: async () => {
        refreshCalls += 1;
        return null;
      },
      revoke: async () => false,
    };
    const app = createStudioAuthRoutes({ service, audit: async () => undefined });

    const response = await app.handle(new Request("https://console.example.com/auth/refresh", {
      method: "POST",
      headers: {
        cookie: "__Host-supacloud_session=current-token",
        origin: "https://evil.example.net",
      },
    }));

    expect(response.status).toBe(403);
    expect(refreshCalls).toBe(0);
  });

  test("rejects cross-origin login before checking credentials", async () => {
    let loginCalls = 0;
    const actions: string[] = [];
    const service: StudioSessionService = {
      login: async () => {
        loginCalls += 1;
        return { ok: false, reason: "invalid_credentials" };
      },
      verify: async () => null,
      refresh: async () => null,
      revoke: async () => false,
    };
    const app = createStudioAuthRoutes({
      service,
      audit: async (input) => { actions.push(input.action || ""); },
    });

    const response = await app.handle(new Request("https://console.example.com/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://attacker.example.net",
      },
      body: JSON.stringify({ username: "admin", password: "stolen-password" }),
    }));

    expect(response.status).toBe(403);
    expect(response.headers.get("set-cookie")).toBeNull();
    expect(loginCalls).toBe(0);
    expect(actions).toEqual(["studio_login_csrf_denied"]);
  });

  test("rejects cross-site browser login even when Origin is omitted", async () => {
    let loginCalls = 0;
    const service: StudioSessionService = {
      login: async () => {
        loginCalls += 1;
        return { ok: false, reason: "invalid_credentials" };
      },
      verify: async () => null,
      refresh: async () => null,
      revoke: async () => false,
    };
    const app = createStudioAuthRoutes({ service, audit: async () => undefined });

    const response = await app.handle(new Request("https://console.example.com/auth/login", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sec-fetch-site": "cross-site",
      },
      body: JSON.stringify({ username: "admin", password: "wrong" }),
    }));

    expect(response.status).toBe(403);
    expect(loginCalls).toBe(0);
  });

  test("returns a retry window and audits locked login attempts", async () => {
    const actions: string[] = [];
    const service: StudioSessionService = {
      login: async () => ({ ok: false, reason: "locked", retryAfterSeconds: 120 }),
      verify: async () => null,
      refresh: async () => null,
      revoke: async () => false,
    };
    const app = createStudioAuthRoutes({
      service,
      audit: async (input) => { actions.push(input.action || ""); },
    });

    const response = await app.handle(new Request("https://console.example.com/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: "admin", password: "wrong" }),
    }));

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("120");
    expect(actions).toEqual(["studio_login_locked"]);
  });

  test("session inspection and same-origin logout use and revoke the opaque cookie", async () => {
    const revoked: string[] = [];
    const service: StudioSessionService = {
      login: async () => ({ ok: false, reason: "invalid_credentials" }),
      verify: async (token) => token === "active-token"
        ? { id: "session-1", username: "admin", expiresAt: new Date("2026-07-11T00:15:00.000Z") }
        : null,
      refresh: async () => null,
      revoke: async (token) => {
        revoked.push(token);
        return true;
      },
    };
    const app = createStudioAuthRoutes({ service, audit: async () => undefined });

    const sessionResponse = await app.handle(new Request("https://console.example.com/auth/session", {
      headers: { cookie: "__Host-supacloud_session=active-token" },
    }));
    expect(sessionResponse.status).toBe(200);
    expect(await sessionResponse.json()).toMatchObject({ valid: true, username: "admin" });

    const logoutResponse = await app.handle(new Request("https://console.example.com/auth/logout", {
      method: "POST",
      headers: {
        cookie: "__Host-supacloud_session=active-token",
        origin: "https://console.example.com",
      },
    }));
    expect(logoutResponse.status).toBe(200);
    expect(revoked).toEqual(["active-token"]);
    expect(logoutResponse.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  test("authorizes, exchanges PKCE code, runs device flow, inspects, lists, and revokes CLI sessions", async () => {
    const codes = new Map<string, { username: string; scope: "admin" | "project"; projectRef: string | null; label: string; codeChallenge: string; redirectUri: string; expiresAt: Date; consumed: boolean }>();
    const sessions = new Map<string, { id: string; username: string; scope: "admin" | "project"; projectRef: string | null; label: string; createdAt: Date; lastSeenAt: Date; expiresAt: Date; revokedAt: Date | null; active: boolean }>();
    const deviceCodes = new Map<string, { id: string; userCode: string; status: "pending" | "approved" | "denied" | "consumed"; username: string | null; scope: "admin" | "project" | null; projectRef: string | null; label: string; expiresAt: Date }>();
    let seq = 0;
    const repo: CliSessionRepository = {
      async createLoginCode(input) {
        const record = { id: `c-${++seq}`, ...input, consumed: false };
        codes.set(input.codeHash, record);
        return record;
      },
      async consumeLoginCode(codeHash) {
        const record = codes.get(codeHash);
        if (!record || record.consumed) return null;
        record.consumed = true;
        return record;
      },
      async createSession(input) {
        const nowDate = new Date();
        const record = {
          id: `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`,
          ...input,
          createdAt: nowDate,
          lastSeenAt: nowDate,
          revokedAt: null,
          active: true,
        };
        sessions.set(input.tokenHash, record);
        return record;
      },
      async findActiveByTokenHash(tokenHash, renewal) {
        const record = sessions.get(tokenHash);
        if (!record || record.revokedAt !== null || record.expiresAt.getTime() <= Date.now()) return null;
        if (renewal && record.expiresAt.getTime() <= renewal.renewIfBefore.getTime()) {
          record.expiresAt = renewal.newExpiresAt;
        }
        return record;
      },
      async revokeByTokenHash(tokenHash) {
        const record = sessions.get(tokenHash);
        if (!record || record.revokedAt !== null) return false;
        record.revokedAt = new Date();
        record.active = false;
        return true;
      },
      async listSessions() {
        return [...sessions.values()];
      },
      async revokeById(id) {
        for (const record of sessions.values()) {
          if (record.id === id && record.revokedAt === null) {
            record.revokedAt = new Date();
            record.active = false;
            return true;
          }
        }
        return false;
      },
      async createDeviceCode(input) {
        const record = {
          id: `d-${++seq}`,
          userCode: input.userCode,
          status: "pending" as const,
          username: null,
          scope: null,
          projectRef: input.projectRef,
          label: input.label,
          expiresAt: input.expiresAt,
        };
        deviceCodes.set(input.deviceCodeHash, record);
        return record;
      },
      async findDeviceCodeByHash(deviceCodeHash) {
        return deviceCodes.get(deviceCodeHash) ?? null;
      },
      async decideDeviceCode(input) {
        for (const record of deviceCodes.values()) {
          if (record.userCode === input.userCode && record.status === "pending") {
            record.status = input.decision === "approve" ? "approved" : "denied";
            record.username = input.username;
            record.scope = input.decision === "approve" ? input.scope : null;
            record.projectRef = input.decision === "approve" ? input.projectRef : null;
            return record;
          }
        }
        return null;
      },
      async consumeApprovedDeviceCode(deviceCodeHash) {
        const record = deviceCodes.get(deviceCodeHash);
        if (!record || record.status !== "approved") return null;
        record.status = "consumed";
        return record;
      },
      async consumeDeniedDeviceCode(deviceCodeHash) {
        const record = deviceCodes.get(deviceCodeHash);
        if (!record || record.status !== "denied") return false;
        record.status = "consumed";
        return true;
      },
    };
    const cliService: CliSessionService = createCliSessionService({ repository: repo });
    const studioService: StudioSessionService = {
      login: async () => ({ ok: false, reason: "invalid_credentials" }),
      verify: async (token) => token === "studio-cookie"
        ? { id: "st-1", username: "admin", expiresAt: new Date(Date.now() + 60_000) }
        : null,
      refresh: async () => null,
      revoke: async () => false,
    };
    const app = createStudioAuthRoutes({
      service: studioService,
      cliService,
      projectLookup: async (ref) => ref === "proj_1" ? { ref: "proj_1" } : null,
      authResolver: async (request) => {
        const auth = request.headers.get("authorization");
        if (auth === "Bearer master-token") return { role: "master", principalId: "master" };
        if (auth === "Bearer proj-key" && new URL(request.url).pathname.startsWith("/v1/projects/proj_1/")) {
          return { role: "project", ref: "proj_1", principalId: "project:proj_1" };
        }
        return { status: 401, body: { error: "Invalid token" } };
      },
      audit: async () => undefined,
    });

    const verifier = "cli-verifier-0123456789abcdef0123456789abcd";
    const challenge = computePkceChallenge(verifier);
    const redirectUri = "http://127.0.0.1:43210/callback";
    const state = "state_0123456789abcdef";

    // Reject cross-origin authorize
    const csrfRes = await app.handle(new Request("https://console.example.com/auth/cli/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "__Host-supacloud_session=studio-cookie",
        origin: "https://evil.example.net",
      },
      body: JSON.stringify({ state, code_challenge: challenge, redirect_uri: redirectUri, scope: "project", project_ref: "proj_1" }),
    }));
    expect(csrfRes.status).toBe(403);

    // Reject unauthenticated authorize
    const unauthRes = await app.handle(new Request("https://console.example.com/auth/cli/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "https://console.example.com",
      },
      body: JSON.stringify({ state, code_challenge: challenge, redirect_uri: redirectUri, scope: "project", project_ref: "proj_1" }),
    }));
    expect(unauthRes.status).toBe(401);

    // Reject unknown project
    const missingProjRes = await app.handle(new Request("https://console.example.com/auth/cli/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "__Host-supacloud_session=studio-cookie",
        origin: "https://console.example.com",
      },
      body: JSON.stringify({ state, code_challenge: challenge, redirect_uri: redirectUri, scope: "project", project_ref: "missing" }),
    }));
    expect(missingProjRes.status).toBe(404);

    // Authorize valid request
    const authRes = await app.handle(new Request("https://console.example.com/auth/cli/authorize", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "__Host-supacloud_session=studio-cookie",
        origin: "https://console.example.com",
      },
      body: JSON.stringify({ state, code_challenge: challenge, redirect_uri: redirectUri, scope: "project", project_ref: "proj_1", label: "macbook" }),
    }));
    expect(authRes.status).toBe(200);
    const authPayload = await authRes.json() as { ok: boolean; redirect_url: string };
    expect(authPayload.ok).toBe(true);
    const callbackUrl = new URL(authPayload.redirect_url);
    expect(callbackUrl.searchParams.get("state")).toBe(state);
    const code = callbackUrl.searchParams.get("code") || "";

    // Complete PKCE exchange
    const completeRes = await app.handle(new Request("https://console.example.com/auth/cli/complete", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, code_verifier: verifier, redirect_uri: redirectUri }),
    }));
    expect(completeRes.status).toBe(200);
    const completed = await completeRes.json() as { ok: boolean; access_token: string; scope: string; project_ref: string; username: string };
    expect(completed.ok).toBe(true);
    expect(completed.access_token.startsWith("sc_cli_")).toBe(true);
    expect(completed).toMatchObject({ scope: "project", project_ref: "proj_1", username: "admin" });

    // Inspect CLI session & project-key session
    const inspectRes = await app.handle(new Request("https://console.example.com/auth/cli/session", {
      headers: { authorization: `Bearer ${completed.access_token}` },
    }));
    expect(inspectRes.status).toBe(200);
    expect(await inspectRes.json()).toMatchObject({
      authenticated: true,
      kind: "cli_session",
      scope: "project",
      project_ref: "proj_1",
    });

    const projectKeyRes = await app.handle(new Request("https://console.example.com/auth/cli/session?project_ref=proj_1", {
      headers: { authorization: "Bearer proj-key" },
    }));
    expect(projectKeyRes.status).toBe(200);
    expect(await projectKeyRes.json()).toMatchObject({
      authenticated: true,
      kind: "project",
      scope: "project",
      project_ref: "proj_1",
    });

    // Revoke CLI session
    const logoutCliRes = await app.handle(new Request("https://console.example.com/auth/cli/logout", {
      method: "POST",
      headers: { authorization: `Bearer ${completed.access_token}` },
    }));
    expect(logoutCliRes.status).toBe(200);
    expect(await logoutCliRes.json()).toEqual({ ok: true, revoked: true });

    const afterRevoke = await app.handle(new Request("https://console.example.com/auth/cli/session", {
      headers: { authorization: `Bearer ${completed.access_token}` },
    }));
    expect(afterRevoke.status).toBe(401);

    // Device authorization flow
    const deviceStartRes = await app.handle(new Request("https://console.example.com/auth/cli/device", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label: "ssh-host", project_ref: "proj_1", scope: "admin" }),
    }));
    expect(deviceStartRes.status).toBe(200);
    const deviceStarted = await deviceStartRes.json() as {
      ok: boolean;
      device_code: string;
      user_code: string;
      verification_uri_complete: string;
    };
    expect(deviceStarted.ok).toBe(true);
    expect(deviceStarted.verification_uri_complete).toContain(deviceStarted.user_code);
    expect(deviceStarted.verification_uri_complete).toContain("scope=admin");

    const pendingPoll = await app.handle(new Request("https://console.example.com/auth/cli/device/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_code: deviceStarted.device_code }),
    }));
    expect(await pendingPoll.json()).toEqual({ status: "pending", interval: 3 });

    // Cross-origin device approve rejected
    const csrfDeviceApprove = await app.handle(new Request("https://console.example.com/auth/cli/device/approve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "__Host-supacloud_session=studio-cookie",
        origin: "https://evil.example.net",
      },
      body: JSON.stringify({ user_code: deviceStarted.user_code, decision: "approve", scope: "admin" }),
    }));
    expect(csrfDeviceApprove.status).toBe(403);

    const deviceApproveRes = await app.handle(new Request("https://console.example.com/auth/cli/device/approve", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        cookie: "__Host-supacloud_session=studio-cookie",
        origin: "https://console.example.com",
      },
      body: JSON.stringify({ user_code: deviceStarted.user_code, decision: "approve", scope: "project", project_ref: "proj_1" }),
    }));
    expect(deviceApproveRes.status).toBe(200);

    const approvedPoll = await app.handle(new Request("https://console.example.com/auth/cli/device/poll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_code: deviceStarted.device_code }),
    }));
    const approvedData = await approvedPoll.json() as { status: string; access_token: string; project_ref: string };
    expect(approvedData.status).toBe("approved");
    expect(approvedData.access_token.startsWith("sc_cli_")).toBe(true);
    expect(approvedData.project_ref).toBe("proj_1");

    // List CLI sessions and revoke by ID
    const unauthList = await app.handle(new Request("https://console.example.com/auth/cli/sessions"));
    expect(unauthList.status).toBe(401);

    const listRes = await app.handle(new Request("https://console.example.com/auth/cli/sessions", {
      headers: { cookie: "__Host-supacloud_session=studio-cookie" },
    }));
    expect(listRes.status).toBe(200);
    const listData = await listRes.json() as { sessions: Array<{ id: string; active: boolean; label: string }> };
    const activeDeviceSession = listData.sessions.find((s) => s.label === "ssh-host");
    expect(activeDeviceSession?.active).toBe(true);

    const csrfRevokeById = await app.handle(new Request(`https://console.example.com/auth/cli/sessions/${activeDeviceSession!.id}`, {
      method: "DELETE",
      headers: {
        cookie: "__Host-supacloud_session=studio-cookie",
        origin: "https://evil.example.net",
      },
    }));
    expect(csrfRevokeById.status).toBe(403);

    const revokeByIdRes = await app.handle(new Request(`https://console.example.com/auth/cli/sessions/${activeDeviceSession!.id}`, {
      method: "DELETE",
      headers: {
        cookie: "__Host-supacloud_session=studio-cookie",
        origin: "https://console.example.com",
      },
    }));
    expect(revokeByIdRes.status).toBe(200);
    expect(await revokeByIdRes.json()).toEqual({ ok: true, revoked: true });

    const verifyAfterIdRevoke = await app.handle(new Request("https://console.example.com/auth/cli/session", {
      headers: { authorization: `Bearer ${approvedData.access_token}` },
    }));
    expect(verifyAfterIdRevoke.status).toBe(401);
  });
});
