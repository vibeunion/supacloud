import { describe, expect, test } from "bun:test";
import { createVerify, generateKeyPairSync } from "node:crypto";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectNotificationRoutes } from "../../src/routes/project-notifications";
import {
  NotificationDeliveryService,
  notificationDeliveryInternals,
} from "../../src/services/notification-delivery.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(configPatch: Record<string, unknown> = {}): Project {
  return {
    id: "proj-push-1",
    ref: "proj-push",
    organization_id: null,
    name: "Push Project",
    db_name: "supa_push",
    db_user: "supa_push",
    db_password: "pw",
    jwt_secret: "jwt",
    anon_key: "anon",
    service_role_key: "service",
    s3_bucket: "bucket",
    region: "local",
    status: "active",
    config: configPatch,
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };
}

function createFakePushDb() {
  const devices = new Map<string, Record<string, unknown>>();
  const deliveries: Array<Record<string, unknown>> = [];
  const inbox: Array<Record<string, unknown>> = [];

  const fn = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
    const q = strings.join("?");
    if (q.includes("INSERT INTO project_notification_devices")) {
      const [id, projectRef, userId, platform, token, endpoint, p256dh, authSecret, metaJson] = values as [
        string,
        string,
        string | null,
        string,
        string,
        string | null,
        string | null,
        string | null,
        string,
      ];
      const existing = devices.get(`${projectRef}:${platform}:${token}`);
      const row: Record<string, unknown> = {
        id: existing ? existing["id"] : id,
        project_ref: projectRef,
        user_id: userId ?? existing?.["user_id"] ?? null,
        platform,
        token,
        endpoint: endpoint ?? existing?.["endpoint"] ?? null,
        p256dh: p256dh ?? existing?.["p256dh"] ?? null,
        auth_secret: authSecret ?? existing?.["auth_secret"] ?? null,
        metadata: JSON.parse(metaJson),
        last_seen_at: "2026-06-01T00:00:00.000Z",
        revoked_at: null,
        created_at: existing?.["created_at"] ?? "2026-06-01T00:00:00.000Z",
      };
      devices.set(`${projectRef}:${platform}:${token}`, row);
      return [row];
    }
    if (q.includes("UPDATE project_notification_devices")) {
      const [projectRef, token] = values as [string, string];
      for (const row of devices.values()) {
        if (row["project_ref"] === projectRef && row["token"] === token) {
          row["revoked_at"] = "2026-06-01T01:00:00.000Z";
        }
      }
      return [];
    }
    if (q.includes("DELETE FROM project_notification_devices")) {
      const [projectRef, deviceId] = values as [string, string];
      for (const [k, row] of devices.entries()) {
        if (row["project_ref"] === projectRef && row["id"] === deviceId) {
          devices.delete(k);
          return [{ id: deviceId }];
        }
      }
      return [];
    }
    if (q.includes("FROM project_notification_devices")) {
      const [projectRef, userId, , includeRevoked] = values as [string, string | null, string | null, boolean];
      return [...devices.values()].filter((row) => {
        if (row["project_ref"] !== projectRef) return false;
        if (userId && row["user_id"] !== userId) return false;
        if (!includeRevoked && row["revoked_at"] !== null) return false;
        return true;
      });
    }
    if (q.includes("COUNT(*)::int AS count") && q.includes("FROM project_notification_deliveries")) {
      return [{ count: 0 }];
    }
    if (q.includes("INSERT INTO project_notification_inbox")) {
      inbox.push({ id: values[0], channel: values[2], recipient: values[3], subject: values[5] });
      return [];
    }
    if (q.includes("INSERT INTO project_notification_deliveries")) {
      deliveries.push({ id: values[0], channel: values[2], status: values[7] });
      return [];
    }
    if (q.includes("FROM project_notification_deliveries")) {
      return [];
    }
    return [];
  };

  return Object.assign(fn, {
    unsafe: async () => [],
    devices,
    deliveries,
    inbox,
  }) as unknown as SQL & {
    devices: Map<string, Record<string, unknown>>;
    deliveries: Array<Record<string, unknown>>;
    inbox: Array<Record<string, unknown>>;
  };
}

describe("push notifications (VAPID/APNs/FCM) & device registry", () => {
  test("builds valid ES256 VAPID and APNs JWTs verifiable with the corresponding public key", () => {
    const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const privPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();

    const vapidJwt = notificationDeliveryInternals.buildVapidJwt({
      endpointUrl: "https://fcm.googleapis.com/fcm/send/abc",
      subject: "mailto:ops@supacloud.dev",
      privateKeyPem: privPem,
      nowMs: Date.parse("2026-06-01T00:00:00Z"),
    });
    const [vHead, vBody, vSig] = vapidJwt.split(".");
    expect(vHead && vBody && vSig).toBeTruthy();
    const verifier = createVerify("SHA256");
    verifier.update(`${vHead}.${vBody}`);
    expect(verifier.verify({ key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(vSig!, "base64url"))).toBe(true);
    expect(JSON.parse(Buffer.from(vBody!, "base64url").toString("utf8"))).toMatchObject({
      aud: "https://fcm.googleapis.com",
      sub: "mailto:ops@supacloud.dev",
    });

    const apnsJwt = notificationDeliveryInternals.buildApnsJwt({
      keyId: "KEY12345",
      teamId: "TEAM9999",
      privateKeyPem: privPem,
      nowMs: Date.parse("2026-06-01T00:00:00Z"),
    });
    const [aHead, aBody, aSig] = apnsJwt.split(".");
    expect(JSON.parse(Buffer.from(aHead!, "base64url").toString("utf8"))).toEqual({ alg: "ES256", kid: "KEY12345" });
    expect(JSON.parse(Buffer.from(aBody!, "base64url").toString("utf8"))["iss"]).toBe("TEAM9999");
    const apnsVerifier = createVerify("SHA256");
    apnsVerifier.update(`${aHead}.${aBody}`);
    expect(apnsVerifier.verify({ key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(aSig!, "base64url"))).toBe(true);
  });

  test("registers devices, intercepts push in dev_inbox, and revokes stale tokens in live mode", async () => {
    const db = createFakePushDb();
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
    const vapidPriv = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
    const outboundCalls: Array<{ url: string; auth: string | null }> = [];

    let liveConfig = false;
    const svc = new NotificationDeliveryService({
      db,
      findProject: async () =>
        makeProject(
          liveConfig
            ? {
                notifications: {
                  mode: "live",
                  dev_inbox_enabled: false,
                  push: {
                    provider: "web_push",
                    vapid_subject: "mailto:ops@supacloud.dev",
                    vapid_public_key: "BPubKeyExample",
                  },
                },
              }
            : {
                notifications: { mode: "dev_inbox", dev_inbox_enabled: true },
              },
        ),
      readSecret: async (_ref, name) => (name === "push_vapid_private_key" ? vapidPriv : null),
      egressFetch: async (_ref, url, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        outboundCalls.push({ url, auth });
        if (url.includes("stale-sub")) {
          return { status: 410, headers: {}, bodyText: "Gone" };
        }
        return { status: 201, headers: { location: "https://push.svc/msg/99" }, bodyText: "" };
      },
    });

    await svc.registerDevice("proj-push", {
      user_id: "user_1",
      platform: "web_push",
      token: "https://push.example/ok-sub",
    });
    await svc.registerDevice("proj-push", {
      user_id: "user_1",
      platform: "web_push",
      token: "https://push.example/stale-sub",
    });

    const devRes = await svc.sendPush("proj-push", {
      to_user_id: "user_1",
      title: "Preview Alert",
      body: "Dev inbox captured",
    });
    expect(devRes.status).toBe("intercepted");
    expect(devRes.channel).toBe("push");
    expect(db.inbox.length).toBe(1);

    liveConfig = true;
    const liveRes = await svc.sendPush("proj-push", {
      to_user_id: "user_1",
      title: "Live Alert",
      body: "Push delivered",
    });
    expect(liveRes.status).toBe("succeeded");
    expect(liveRes.push_summary).toEqual({
      targeted: 2,
      succeeded: 1,
      failed: 1,
      revoked_tokens: ["https://push.example/stale-sub"],
    });
    expect(outboundCalls.length).toBe(2);
    expect(outboundCalls[0]?.auth).toStartWith("vapid t=");

    const remainingActive = await svc.listDevices("proj-push", { user_id: "user_1" });
    expect(remainingActive.map((d) => d.token)).toEqual(["https://push.example/ok-sub"]);

    const secret = "push-cap-secret";
    const app = createProjectNotificationRoutes({
      service: svc,
      capabilitySecret: secret,
      requireProject: async () => ({ status: 401, body: { error: "unauthorized" } }),
    });
    const cap = createPlatformCapability(secret, {
      projectRef: "proj-push",
      subject: "fn-notif",
      scopes: ["notifications"],
      ttlMs: 60_000,
    });
    const routeRes = await app.handle(
      new Request("http://localhost/v1/projects/proj-push/notifications/devices", {
        method: "POST",
        headers: { "content-type": "application/json", "x-supacloud-capability": cap },
        body: JSON.stringify({ platform: "fcm", token: "fcm-tok-1", user_id: "user_2" }),
      }),
    );
    expect(routeRes.status).toBe(200);
  });
});
