import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  CLI_TOKEN_PREFIX,
  computePkceChallenge,
  createCliSessionService,
  isValidLoopbackRedirectUri,
  normalizeUserCode,
} from "../../src/services/cli-session.service";
import type {
  CliDeviceCodeRecord,
  CliLoginCodeRecord,
  CliSessionListItem,
  CliSessionRecord,
  CliSessionRepository,
} from "../../src/repositories/cli-session.repository";

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function createMemoryCliSessionRepository(now: () => Date = () => new Date()): {
  repo: CliSessionRepository;
  codes: Map<string, CliLoginCodeRecord & { consumed: boolean }>;
  sessions: Map<string, CliSessionListItem>;
  deviceCodes: Map<string, CliDeviceCodeRecord>;
} {
  const codes = new Map<string, CliLoginCodeRecord & { consumed: boolean }>();
  const sessions = new Map<string, CliSessionListItem>();
  const deviceCodes = new Map<string, CliDeviceCodeRecord>();
  let sequence = 0;

  const repo: CliSessionRepository = {
    async createLoginCode(input) {
      const record: CliLoginCodeRecord & { consumed: boolean } = {
        id: `code-${++sequence}`,
        username: input.username,
        scope: input.scope,
        projectRef: input.projectRef,
        label: input.label,
        codeChallenge: input.codeChallenge,
        redirectUri: input.redirectUri,
        expiresAt: input.expiresAt,
        consumed: false,
      };
      codes.set(input.codeHash, record);
      return record;
    },
    async consumeLoginCode(codeHash) {
      const record = codes.get(codeHash);
      if (!record || record.consumed || record.expiresAt.getTime() <= now().getTime()) {
        return null;
      }
      record.consumed = true;
      return record;
    },
    async createSession(input) {
      const current = now();
      const record: CliSessionListItem = {
        id: `00000000-0000-4000-8000-${String(++sequence).padStart(12, "0")}`,
        username: input.username,
        scope: input.scope,
        projectRef: input.projectRef,
        label: input.label,
        createdAt: current,
        lastSeenAt: current,
        expiresAt: input.expiresAt,
        revokedAt: null,
        active: true,
      };
      sessions.set(input.tokenHash, record);
      return record;
    },
    async findActiveByTokenHash(tokenHash, renewal) {
      const record = sessions.get(tokenHash);
      const currentMs = now().getTime();
      if (!record || record.revokedAt !== null || record.expiresAt.getTime() <= currentMs) {
        return null;
      }
      record.lastSeenAt = now();
      if (renewal && record.expiresAt.getTime() <= renewal.renewIfBefore.getTime()) {
        record.expiresAt = renewal.newExpiresAt;
      }
      return record;
    },
    async revokeByTokenHash(tokenHash) {
      const record = sessions.get(tokenHash);
      if (!record || record.revokedAt !== null) return false;
      record.revokedAt = now();
      record.active = false;
      return true;
    },
    async listSessions(limit = 100) {
      return [...sessions.values()].slice(0, limit).map((item) => ({
        ...item,
        active: item.revokedAt === null && item.expiresAt.getTime() > now().getTime(),
      }));
    },
    async revokeById(id) {
      for (const record of sessions.values()) {
        if (record.id === id && record.revokedAt === null) {
          record.revokedAt = now();
          record.active = false;
          return true;
        }
      }
      return false;
    },
    async createDeviceCode(input) {
      const record: CliDeviceCodeRecord = {
        id: `dev-${++sequence}`,
        userCode: input.userCode,
        status: "pending",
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
        if (
          record.userCode === input.userCode
          && record.status === "pending"
          && record.expiresAt.getTime() > now().getTime()
        ) {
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
      if (!record || record.status !== "approved" || record.expiresAt.getTime() <= now().getTime()) {
        return null;
      }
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

  return { repo, codes, sessions, deviceCodes };
}

describe("CliSessionService", () => {
  test.each([
    ["http://127.0.0.1:45678/callback", true],
    ["http://[::1]:54321/callback", true],
    ["https://127.0.0.1:45678/callback", false],
    ["http://localhost:45678/callback", false],
    ["http://evil.example.com:45678/callback", false],
    ["http://127.0.0.1:80/callback", false],
    ["http://127.0.0.1:45678/other", false],
    ["http://127.0.0.1:45678/callback?x=1", false],
    ["http://user:pass@127.0.0.1:45678/callback", false],
  ])("validates loopback redirect URI %s -> %s", (uri, expected) => {
    expect(isValidLoopbackRedirectUri(uri)).toBe(expected);
  });

  test("normalizes valid user codes and rejects ambiguous or malformed inputs", () => {
    expect(normalizeUserCode("abcd efgh")).toBe("ABCD-EFGH");
    expect(normalizeUserCode("wxyz2345")).toBe("WXYZ-2345");
    expect(normalizeUserCode("ABCD01OI")).toBeNull();
    expect(normalizeUserCode("SHORT")).toBeNull();
  });

  test("issues hashed PKCE codes, exchanges once, verifies, renews sliding TTL, and revokes", async () => {
    let currentMs = Date.parse("2026-12-08T00:00:00.000Z");
    const now = () => new Date(currentMs);
    const { repo, codes, sessions } = createMemoryCliSessionRepository(now);
    let tokenCounter = 0;
    const service = createCliSessionService({
      repository: repo,
      now,
      randomToken: () => `secret-value-${++tokenCounter}-padding-0123456789abcdef`,
    });

    const verifier = "verifier-0123456789abcdef0123456789abcdef";
    const challenge = computePkceChallenge(verifier);
    const redirectUri = "http://127.0.0.1:41234/callback";

    const authorized = await service.authorize({
      username: "admin",
      scope: "project",
      projectRef: "proj_1",
      label: "dev-mac",
      codeChallenge: challenge,
      redirectUri,
    });

    expect(codes.has(authorized.code)).toBe(false);
    expect(codes.has(sha256(authorized.code))).toBe(true);

    const completed = await service.complete({
      code: authorized.code,
      codeVerifier: verifier,
      redirectUri,
      clientIp: "127.0.0.1",
      userAgent: "supacloud-cli",
    });

    expect(completed.ok).toBe(true);
    if (!completed.ok) throw new Error("expected completion success");
    expect(completed.accessToken.startsWith(CLI_TOKEN_PREFIX)).toBe(true);
    expect(completed.session).toMatchObject({
      username: "admin",
      scope: "project",
      projectRef: "proj_1",
      label: "dev-mac",
    });
    expect(sessions.has(completed.accessToken)).toBe(false);
    expect(sessions.has(sha256(completed.accessToken))).toBe(true);

    const initialExpiry = completed.session.expiresAt.getTime();

    // Advance 5 days (remaining 25 days > 15 days): should NOT slide expiry.
    currentMs += 5 * 24 * 60 * 60 * 1000;
    const verifiedEarly = await service.verify(completed.accessToken);
    expect(verifiedEarly?.expiresAt.getTime()).toBe(initialExpiry);

    // Advance 15 more days (20 days elapsed, 10 days left <= 15 days): should renew 30 days from now.
    currentMs += 15 * 24 * 60 * 60 * 1000;
    const verifiedRenewed = await service.verify(completed.accessToken);
    expect(verifiedRenewed?.expiresAt.getTime()).toBe(currentMs + 30 * 24 * 60 * 60 * 1000);

    // Single-use code cannot be replayed.
    const replay = await service.complete({
      code: authorized.code,
      codeVerifier: verifier,
      redirectUri,
      clientIp: "127.0.0.1",
      userAgent: "supacloud-cli",
    });
    expect(replay).toEqual({ ok: false, reason: "invalid_or_expired_code" });

    expect(await service.revoke(completed.accessToken)).toBe(true);
    expect(await service.verify(completed.accessToken)).toBeNull();
  });

  test("rejects PKCE verifier or redirect_uri mismatches", async () => {
    const { repo } = createMemoryCliSessionRepository();
    const service = createCliSessionService({ repository: repo });

    const verifier = "correct-verifier-0123456789abcdef0123456789";
    const authorized = await service.authorize({
      username: "admin",
      scope: "admin",
      codeChallenge: computePkceChallenge(verifier),
      redirectUri: "http://127.0.0.1:41235/callback",
    });

    const wrongVerifier = await service.complete({
      code: authorized.code,
      codeVerifier: "wrong-verifier-0123456789abcdef0123456789ab",
      redirectUri: "http://127.0.0.1:41235/callback",
      clientIp: "127.0.0.1",
      userAgent: "cli",
    });
    expect(wrongVerifier).toEqual({ ok: false, reason: "verification_failed" });

    const authorized2 = await service.authorize({
      username: "admin",
      scope: "admin",
      codeChallenge: computePkceChallenge(verifier),
      redirectUri: "http://127.0.0.1:41235/callback",
    });
    const wrongRedirect = await service.complete({
      code: authorized2.code,
      codeVerifier: verifier,
      redirectUri: "http://127.0.0.1:49999/callback",
      clientIp: "127.0.0.1",
      userAgent: "cli",
    });
    expect(wrongRedirect).toEqual({ ok: false, reason: "verification_failed" });
  });

  test("handles device authorization approve, single-use poll, deny, and revokeById", async () => {
    const currentMs = Date.parse("2026-12-08T00:00:00.000Z");
    const now = () => new Date(currentMs);
    const { repo, deviceCodes } = createMemoryCliSessionRepository(now);
    let tokenCounter = 0;
    const service = createCliSessionService({
      repository: repo,
      now,
      randomToken: () => `device-secret-${++tokenCounter}-padding-0123456789abcdef`,
      randomUserCode: () => "WXYZ-2345",
    });

    const started = await service.startDeviceAuthorization({ label: "ssh-box", projectRef: "proj_1" });
    expect(started.userCode).toBe("WXYZ-2345");
    expect(deviceCodes.has(started.deviceCode)).toBe(false);
    expect(deviceCodes.has(sha256(started.deviceCode))).toBe(true);

    expect(await service.pollDeviceAuthorization({
      deviceCode: started.deviceCode,
      clientIp: "127.0.0.1",
      userAgent: "cli",
    })).toEqual({ status: "pending", intervalSeconds: 3 });

    const approved = await service.decideDeviceAuthorization({
      userCode: "wxyz2345",
      decision: "approve",
      username: "alice",
      scope: "project",
      projectRef: "proj_1",
    });
    expect(approved).toEqual({ ok: true, status: "approved", userCode: "WXYZ-2345" });

    const polled = await service.pollDeviceAuthorization({
      deviceCode: started.deviceCode,
      clientIp: "127.0.0.1",
      userAgent: "cli",
    });
    expect(polled.status).toBe("approved");
    if (polled.status !== "approved") throw new Error("expected approved poll");
    expect(polled.accessToken.startsWith(CLI_TOKEN_PREFIX)).toBe(true);
    expect(polled.session).toMatchObject({
      username: "alice",
      scope: "project",
      projectRef: "proj_1",
      label: "ssh-box",
    });

    // Polling again cannot replay or mint a second session.
    expect(await service.pollDeviceAuthorization({
      deviceCode: started.deviceCode,
      clientIp: "127.0.0.1",
      userAgent: "cli",
    })).toEqual({ status: "expired" });

    // Session appears in listSessions and can be revoked by UUID.
    const listed = await service.listSessions();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.active).toBe(true);
    expect(await service.revokeById("not-a-uuid")).toBe(false);
    expect(await service.revokeById(listed[0]!.id)).toBe(true);
    expect(await service.verify(polled.accessToken)).toBeNull();
  });

  test("handles device authorization denial", async () => {
    const now = () => new Date("2026-12-08T00:00:00.000Z");
    const { repo } = createMemoryCliSessionRepository(now);
    const service = createCliSessionService({
      repository: repo,
      now,
      randomToken: () => "device-deny-token-0123456789abcdef012345",
      randomUserCode: () => "KLMN-6789",
    });

    const started = await service.startDeviceAuthorization({ label: "ci-runner" });
    const denied = await service.decideDeviceAuthorization({
      userCode: started.userCode,
      decision: "deny",
      username: "alice",
    });
    expect(denied).toEqual({ ok: true, status: "denied", userCode: "KLMN-6789" });

    expect(await service.pollDeviceAuthorization({
      deviceCode: started.deviceCode,
      clientIp: "127.0.0.1",
      userAgent: "cli",
    })).toEqual({ status: "denied" });
  });
});
