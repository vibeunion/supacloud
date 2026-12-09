import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectConnectionRoutes } from "../../src/routes/project-connections";
import { createProjectNotificationRoutes } from "../../src/routes/project-notifications";
import {
  isWithinQuietHours,
  NotificationDeliveryService,
} from "../../src/services/notification-delivery.service";
import {
  buildPkceChallenge,
  UserConnectionsService,
} from "../../src/services/user-connections.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(ref = "proj-conn"): Project {
  return {
    id: `${ref}-id`,
    ref,
    organization_id: null,
    name: ref,
    db_name: `supa_${ref}`,
    db_user: `supa_${ref}`,
    db_password: "pw",
    jwt_secret: "jwt",
    anon_key: "anon",
    service_role_key: "service",
    s3_bucket: "bucket",
    region: "local",
    status: "active",
    config: {
      notifications: { mode: "dev_inbox", dev_inbox_enabled: true },
    },
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };
}

describe("Managed User OAuth Connections & In-App Notification Escalation", () => {
  test("UserConnectionsService handles PKCE, encrypted tokens, concurrent refresh locking, proxy, and revoke", async () => {
    const providers = new Map<string, Record<string, unknown>>();
    const states = new Map<string, Record<string, unknown>>();
    const conns = new Map<string, Record<string, unknown>>();
    let nowMs = 1_700_000_000_000;
    let refreshTokenCalls = 0;

    const mockDb = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.startsWith("SELECT client_secret_enc FROM project_oauth_providers")) {
          const row = providers.get(`${String(values[0])}:${String(values[1])}`);
          return row ? [{ client_secret_enc: row["client_secret_enc"] }] : [];
        }
        if (q.startsWith("INSERT INTO project_oauth_providers")) {
          const [ref, key, kind, clientId, secretEnc, authUrl, tokenUrl, scopes, redirectUri, pkce] = values;
          const row = {
            project_ref: String(ref),
            provider_key: String(key),
            provider_kind: String(kind),
            client_id: String(clientId),
            client_secret_enc: secretEnc,
            authorize_url: String(authUrl),
            token_url: String(tokenUrl),
            scopes: JSON.parse(String(scopes)),
            redirect_uri: redirectUri,
            pkce_enabled: Boolean(pkce),
            updated_at: new Date(nowMs).toISOString(),
          };
          providers.set(`${String(ref)}:${String(key)}`, row);
          return [row];
        }
        if (q.startsWith("SELECT * FROM project_oauth_providers") && q.includes("AND provider_key =")) {
          const row = providers.get(`${String(values[0])}:${String(values[1])}`);
          return row ? [row] : [];
        }
        if (q.startsWith("INSERT INTO project_oauth_states")) {
          const [state, ref, userId, providerKey, verifier, redirectUri, scopes, metadata, expiresAt] = values;
          states.set(String(state), {
            state: String(state),
            project_ref: String(ref),
            user_id: String(userId),
            provider_key: String(providerKey),
            code_verifier: verifier,
            redirect_uri: String(redirectUri),
            scopes: JSON.parse(String(scopes)),
            metadata: JSON.parse(String(metadata)),
            expires_at: String(expiresAt),
            consumed_at: null,
          });
          return [];
        }
        if (q.startsWith("UPDATE project_oauth_states SET consumed_at")) {
          const [consumedAt, state, ref] = values;
          const s = states.get(String(state));
          if (!s || s["project_ref"] !== String(ref) || s["consumed_at"] !== null) return [];
          if (Date.parse(String(s["expires_at"])) <= nowMs) return [];
          s["consumed_at"] = String(consumedAt);
          return [s];
        }
        if (q.startsWith("INSERT INTO project_user_connections")) {
          const [id, ref, uid, pKey, extId, accessEnc, refreshEnc, scopes, expAt, meta] = values;
          const row = {
            id: String(id),
            project_ref: String(ref),
            user_id: String(uid),
            provider_key: String(pKey),
            external_account_id: extId,
            access_token_enc: String(accessEnc),
            refresh_token_enc: refreshEnc,
            scopes: JSON.parse(String(scopes)),
            expires_at: expAt,
            status: "active",
            last_error: null,
            metadata: JSON.parse(String(meta)),
            created_at: new Date(nowMs).toISOString(),
            updated_at: new Date(nowMs).toISOString(),
          };
          conns.set(`${String(ref)}:${String(uid)}:${String(pKey)}`, row);
          return [row];
        }
        if (q.startsWith("SELECT * FROM project_user_connections") && q.includes("AND user_id =")) {
          const row = conns.get(`${String(values[0])}:${String(values[1])}:${String(values[2])}`);
          return row ? [row] : [];
        }
        if (q.startsWith("UPDATE project_user_connections SET access_token_enc")) {
          const [nextAccessEnc, nextRefreshEnc, nextExp, connId] = values;
          for (const row of conns.values()) {
            if (row["id"] === String(connId)) {
              row["access_token_enc"] = String(nextAccessEnc);
              if (nextRefreshEnc) row["refresh_token_enc"] = String(nextRefreshEnc);
              row["expires_at"] = nextExp;
              row["status"] = "active";
              row["last_error"] = null;
            }
          }
          return [];
        }
        if (q.startsWith("UPDATE project_user_connections SET status = 'revoked'")) {
          const [ref, id] = values;
          for (const row of conns.values()) {
            if (row["project_ref"] === String(ref) && row["id"] === String(id)) {
              row["status"] = "revoked";
              return [{ id }];
            }
          }
          return [];
        }
        if (q.startsWith("SELECT * FROM project_user_connections WHERE project_ref =")) {
          return [...conns.values()].filter((c) => c["project_ref"] === String(values[0]));
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const locks = new Set<string>();
    const svc = new UserConnectionsService({
      db: mockDb,
      findProject: async (ref) => makeProject(ref),
      encrypt: async (_r, _n, plain) => `enc:${plain}`,
      decrypt: async (_r, _n, cipher) => cipher.replace(/^enc:/, ""),
      evaluateEgress: async (_r, url) => ({ url, bypassAllowed: false }),
      acquireLock: async (_r, key) => {
        if (locks.has(key)) return false;
        locks.add(key);
        return true;
      },
      releaseLock: async (_r, key) => {
        locks.delete(key);
      },
      now: () => nowMs,
      fetchImpl: async (url, init) => {
        const u = String(url);
        if (u === "https://oauth2.googleapis.com/token") {
          const bodyStr = String(init?.body ?? "");
          if (bodyStr.includes("grant_type=authorization_code")) {
            return Response.json({
              access_token: "acc-initial",
              refresh_token: "ref-v1",
              expires_in: 120,
              scope: "email profile",
            });
          }
          refreshTokenCalls += 1;
          return Response.json({
            access_token: `acc-rotated-${refreshTokenCalls}`,
            refresh_token: `ref-rotated-${refreshTokenCalls}`,
            expires_in: 3600,
          });
        }
        if (u === "https://www.googleapis.com/oauth2/v3/userinfo") {
          const hdr = new Headers(init?.headers).get("authorization");
          return Response.json({ sub: "google-user-1", seenAuth: hdr });
        }
        return new Response("Not Found", { status: 404 });
      },
    });

    await svc.upsertProvider("proj-conn", "google", {
      client_id: "cid-1",
      client_secret: "csec-1",
      redirect_uri: "https://app.example.com/cb",
    });

    const authStart = await svc.startAuthorization("proj-conn", { user_id: "u1", provider_key: "google" });
    expect(authStart.pkce_enabled).toBe(true);
    const parsedUrl = new URL(authStart.authorization_url);
    expect(parsedUrl.searchParams.get("code_challenge_method")).toBe("S256");
    expect(buildPkceChallenge("abc").length).toBeGreaterThan(20);

    const conn = await svc.completeCallback("proj-conn", { state: authStart.state, code: "code-1" });
    expect(conn.has_refresh_token).toBe(true);

    // Replay of state must fail
    await expect(svc.completeCallback("proj-conn", { state: authStart.state, code: "code-1" })).rejects.toThrow("already consumed");

    // Advance past token expiry -> auto lock-refresh occurs cleanly
    nowMs += 100_000;
    const tok1 = await svc.getAccessToken("proj-conn", { user_id: "u1", provider_key: "google", min_ttl_sec: 60 });
    expect(tok1.refreshed).toBe(true);
    expect(tok1.access_token).toBe("acc-rotated-1");

    // Subsequent call within TTL does NOT re-refresh
    const tok2 = await svc.getAccessToken("proj-conn", { user_id: "u1", provider_key: "google", min_ttl_sec: 60 });
    expect(tok2.refreshed).toBe(false);
    expect(refreshTokenCalls).toBe(1);

    // Proxy injects bearer token without leaking secrets
    const proxied = await svc.proxyRequest("proj-conn", {
      user_id: "u1",
      provider_key: "google",
      url: "https://www.googleapis.com/oauth2/v3/userinfo",
    });
    expect(proxied.status).toBe(200);
    expect((proxied.body as Record<string, unknown>)["seenAuth"]).toBe("Bearer acc-rotated-1");

    // Route & revoke check
    const secret = "conn-secret";
    const cap = createPlatformCapability(secret, {
      projectRef: "proj-conn",
      subject: "fn-1",
      scopes: ["connections"],
      ttlMs: 60_000,
    });
    const routes = createProjectConnectionRoutes({
      service: svc,
      capabilitySecret: secret,
      requireProject: async () => ({ status: 401, body: { error: "nope" } }),
    });
    const listRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj-conn/connections?user_id=u1", {
        headers: { "x-supacloud-capability": cap },
      }),
    );
    expect(listRes.status).toBe(200);

    await svc.revokeConnection("proj-conn", conn.id);
    await expect(svc.getAccessToken("proj-conn", { user_id: "u1", provider_key: "google" })).rejects.toThrow("revoked");
  });

  test("NotificationDeliveryService supports in-app bell inbox, DND quiet hours, channel preferences, and read-cancelling escalations", async () => {
    expect(
      isWithinQuietHours(
        { quiet_hours_start: "22:00", quiet_hours_end: "08:00", quiet_timezone_offset_min: 0 },
        new Date("2026-01-01T23:30:00Z"),
      ),
    ).toBe(true);
    expect(
      isWithinQuietHours(
        { quiet_hours_start: "22:00", quiet_hours_end: "08:00", quiet_timezone_offset_min: 0 },
        new Date("2026-01-01T14:00:00Z"),
      ),
    ).toBe(false);

    const prefs = new Map<string, Record<string, unknown>>();
    const inApp = new Map<string, Record<string, unknown>>();
    const escalations = new Map<string, Record<string, unknown>>();
    const inboxIntercepted: Array<Record<string, unknown>> = [];
    const realtimeEvents: Array<{ topic: string; event: string }> = [];
    let nowMs = Date.parse("2026-01-01T23:30:00Z");

    const mockDb = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.startsWith("SELECT * FROM project_notification_preferences")) {
          const p = prefs.get(`${String(values[0])}:${String(values[1])}`);
          return p ? [p] : [];
        }
        if (q.startsWith("INSERT INTO project_notification_preferences")) {
          const [ref, uid, inAppE, emailE, smsE, pushE, qs, qe, tz, muted] = values;
          prefs.set(`${String(ref)}:${String(uid)}`, {
            project_ref: String(ref),
            user_id: String(uid),
            in_app_enabled: Boolean(inAppE),
            email_enabled: Boolean(emailE),
            sms_enabled: Boolean(smsE),
            push_enabled: Boolean(pushE),
            quiet_hours_start: qs,
            quiet_hours_end: qe,
            quiet_timezone_offset_min: Number(tz),
            muted_topics: JSON.parse(String(muted)),
          });
          return [];
        }
        if (q.startsWith("INSERT INTO project_in_app_notifications")) {
          const [id, ref, uid, topic, title, body, actionUrl, dedupe, meta, createdAt] = values;
          const row = {
            id: String(id),
            project_ref: String(ref),
            user_id: String(uid),
            topic: String(topic),
            title: String(title),
            body: String(body),
            action_url: actionUrl,
            dedupe_key: dedupe,
            metadata: JSON.parse(String(meta)),
            read_at: null,
            archived_at: null,
            created_at: String(createdAt),
          };
          inApp.set(row.id, row);
          return [row];
        }
        if (q.startsWith("INSERT INTO project_notification_escalations")) {
          const [id, ref, nid, uid, channels, email, phone, subject, triggerAt] = values;
          escalations.set(String(id), {
            id: String(id),
            project_ref: String(ref),
            notification_id: String(nid),
            user_id: String(uid),
            target_channels: JSON.parse(String(channels)),
            email,
            phone,
            subject,
            status: "pending",
            trigger_at: String(triggerAt),
          });
          return [];
        }
        if (q.includes("FROM project_notification_escalations e")) {
          const cutoff = Date.parse(String(values[0]));
          return [...escalations.values()]
            .filter((e) => e["status"] === "pending" && Date.parse(String(e["trigger_at"])) <= cutoff)
            .map((e) => {
              const n = inApp.get(String(e["notification_id"]));
              return {
                ...e,
                n_title: n?.["title"] ?? null,
                n_body: n?.["body"] ?? null,
                n_action_url: n?.["action_url"] ?? null,
                n_read_at: n?.["read_at"] ?? null,
              };
            });
        }
        if (q.startsWith("UPDATE project_notification_escalations SET status = 'cancelled'")) {
          const esc = escalations.get(String(values[1]));
          if (esc) esc["status"] = "cancelled";
          return [];
        }
        if (q.startsWith("UPDATE project_notification_escalations SET status = 'triggered'")) {
          const esc = escalations.get(String(values[1]));
          if (esc) esc["status"] = "triggered";
          return [];
        }
        if (q.startsWith("SELECT COUNT(*)::int AS count FROM project_in_app_notifications")) {
          const ref = String(values[0]);
          const uid = String(values[1]);
          const count = [...inApp.values()].filter(
            (n) => n["project_ref"] === ref && n["user_id"] === uid && n["read_at"] === null && n["archived_at"] === null,
          ).length;
          return [{ count }];
        }
        if (q.startsWith("UPDATE project_in_app_notifications SET read_at")) {
          const [readAt, ref, uid, nid] = values;
          const updated: unknown[] = [];
          for (const n of inApp.values()) {
            if (
              n["project_ref"] === String(ref)
              && n["user_id"] === String(uid)
              && (!nid || n["id"] === String(nid))
              && n["read_at"] === null
            ) {
              n["read_at"] = String(readAt);
              updated.push({ id: n["id"] });
            }
          }
          return updated;
        }
        if (q.includes("INSERT INTO project_notification_inbox")) {
          inboxIntercepted.push({ channel: values[2], recipient: values[3], subject: values[5] });
          return [];
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const svc = new NotificationDeliveryService({
      db: mockDb,
      findProject: async (ref) => makeProject(ref),
      publishRealtime: async (_ref, topic, event) => {
        realtimeEvents.push({ topic, event });
      },
      now: () => nowMs,
    });

    await svc.updatePreference("proj-conn", "u1", {
      quiet_hours_start: "22:00",
      quiet_hours_end: "08:00",
      quiet_timezone_offset_min: 0,
    });

    // Trigger at 23:30 UTC during quiet hours -> in-app created + realtime pushed, email suppressed, escalation scheduled
    const t1 = await svc.triggerNotification("proj-conn", {
      user_id: "u1",
      title: "Comment mention",
      body: "Alice mentioned you",
      channels: ["in_app", "email"],
      email: "u1@example.com",
      escalate_after_sec: 300,
      escalate_channels: ["email"],
    });
    expect(t1.notification).not.toBeNull();
    expect(t1.suppressed).toContain("email");
    expect(t1.escalation_id).not.toBeNull();
    expect(realtimeEvents).toEqual([{ topic: "notifications:u1", event: "notification.created" }]);
    expect((await svc.getUnreadCount("proj-conn", "u1")).unread_count).toBe(1);

    // Trigger a 2nd notification that remains unread
    const t2 = await svc.triggerNotification("proj-conn", {
      user_id: "u1",
      title: "Invoice Overdue",
      body: "Please review",
      channels: ["in_app"],
      email: "u1@example.com",
      escalate_after_sec: 300,
      escalate_channels: ["email"],
    });
    expect((await svc.getUnreadCount("proj-conn", "u1")).unread_count).toBe(2);

    // Mark t1 read before escalation runs -> t1 escalation cancelled, t2 escalation fires
    await svc.markInAppRead("proj-conn", { user_id: "u1", notification_ids: [t1.notification!.id] });
    expect((await svc.getUnreadCount("proj-conn", "u1")).unread_count).toBe(1);

    nowMs += 400_000;
    const escRes = await svc.processDueEscalations(10);
    expect(escRes).toEqual({ checked: 2, triggered: 1, cancelled: 1 });
    expect(inboxIntercepted.some((m) => m["subject"] === "Invoice Overdue")).toBe(true);

    // Verify route wiring for /notifications/in-app/unread-count
    const secret = "notif-secret";
    const cap = createPlatformCapability(secret, {
      projectRef: "proj-conn",
      subject: "fn-1",
      scopes: ["notifications"],
      ttlMs: 60_000,
    });
    const routes = createProjectNotificationRoutes({
      service: svc,
      capabilitySecret: secret,
      requireProject: async () => ({ status: 401, body: { error: "nope" } }),
    });
    const unreadRes = await routes.handle(
      new Request("http://localhost/v1/projects/proj-conn/notifications/in-app/unread-count?user_id=u1", {
        headers: { "x-supacloud-capability": cap },
      }),
    );
    expect(unreadRes.status).toBe(200);
    expect(await unreadRes.json()).toEqual({ project_ref: "proj-conn", user_id: "u1", unread_count: 1 });
  });
});
