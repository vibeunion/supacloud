import { describe, expect, test } from "bun:test";
import {
  createPlatformCapability,
  verifyPlatformCapability,
} from "./platform-capability";

describe("platform capability tokens", () => {
  test("mints and verifies project-scoped multi-scope HMAC tokens", () => {
    const secret = "platform-capability-signing-secret-1234";
    const token = createPlatformCapability(secret, {
      projectRef: "tenant-alpha",
      subject: "fn:assistant",
      scopes: ["ai", "notifications"],
      ttlMs: 60_000,
      now: 10_000,
    });

    const verifiedAi = verifyPlatformCapability(secret, token, {
      projectRef: "tenant-alpha",
      scope: "ai",
      now: 20_000,
    });
    expect(verifiedAi.ok).toBe(true);
    if (verifiedAi.ok) {
      expect(verifiedAi.payload.projectRef).toBe("tenant-alpha");
      expect(verifiedAi.payload.sub).toBe("fn:assistant");
      expect(verifiedAi.payload.scopes).toEqual(["ai", "notifications"]);
    }

    const verifiedNotif = verifyPlatformCapability(secret, token, {
      projectRef: "tenant-alpha",
      scope: "notifications",
      now: 20_000,
    });
    expect(verifiedNotif.ok).toBe(true);
    expect(token).not.toContain(secret);
  });

  test("rejects wrong projectRef, missing scope, expired tokens, and tampered signatures", () => {
    const secret = "platform-capability-signing-secret-1234";
    const token = createPlatformCapability(secret, {
      projectRef: "tenant-alpha",
      subject: "fn:mailer",
      scopes: ["notifications"],
      ttlMs: 30_000,
      now: 1_000,
    });

    expect(
      verifyPlatformCapability(secret, token, { projectRef: "tenant-beta", scope: "notifications", now: 2_000 }).ok,
    ).toBe(false);
    expect(
      verifyPlatformCapability(secret, token, { projectRef: "tenant-alpha", scope: "ai", now: 2_000 }).ok,
    ).toBe(false);
    expect(
      verifyPlatformCapability(secret, token, { projectRef: "tenant-alpha", scope: "notifications", now: 35_000 }).ok,
    ).toBe(false);
    expect(
      verifyPlatformCapability(secret, `${token.slice(0, -4)}xxxx`, { projectRef: "tenant-alpha", scope: "notifications", now: 2_000 }).ok,
    ).toBe(false);
  });
});
