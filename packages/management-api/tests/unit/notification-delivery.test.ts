import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import { config } from "../../src/config";
import type { Project } from "../../src/db";
import { createProjectNotificationRoutes } from "../../src/routes/project-notifications";
import {
  NotificationDeliveryService,
  notificationDeliveryInternals,
} from "../../src/services/notification-delivery.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: "proj-1",
    ref: "tenant-notif",
    organization_id: null,
    name: "Notif App",
    db_name: "supa_tenant_notif",
    db_user: "supa_tenant_notif",
    db_password: "pw",
    jwt_secret: "jwt",
    anon_key: "anon",
    service_role_key: "service",
    s3_bucket: "bucket",
    region: "local",
    status: "active",
    config: {},
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

interface StoredDelivery {
  id: string;
  project_ref: string;
  channel: "email" | "sms";
  provider: string;
  recipient: string;
  subject: string | null;
  template_id: string | null;
  status: "succeeded" | "failed" | "intercepted" | "queued" | "cancelled";
  mode: "live" | "dev_inbox";
  idempotency_key: string | null;
  provider_message_id: string | null;
  error_message: string | null;
  metadata: Record<string, unknown>;
  created_at: string;
}

interface StoredInbox {
  id: string;
  project_ref: string;
  channel: "email" | "sms";
  recipient: string;
  sender: string | null;
  subject: string | null;
  text_body: string | null;
  html_body: string | null;
  template_id: string | null;
  template_params: unknown;
  headers: Record<string, unknown>;
  metadata: Record<string, unknown>;
  created_at: string;
}

function createFakeNotificationDb() {
  const deliveries: StoredDelivery[] = [];
  const inbox: StoredInbox[] = [];

  const fn = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
    const query = strings.join("?");
    if (query.includes("FROM project_notification_deliveries") && query.includes("idempotency_key =")) {
      const [projectRef, channel, key] = values as [string, "email" | "sms", string];
      return deliveries.filter(
        (d) => d.project_ref === projectRef && d.channel === channel && d.idempotency_key === key,
      );
    }
    if (query.includes("FROM project_notification_deliveries") && query.includes("AND recipient =")) {
      const [projectRef, recipient] = values as [string, string];
      const count = deliveries.filter((d) => d.project_ref === projectRef && d.recipient === recipient).length;
      return [{ count }];
    }
    if (query.includes("FROM project_notification_deliveries") && query.includes("COUNT(*)")) {
      const [projectRef] = values as [string];
      const count = deliveries.filter((d) => d.project_ref === projectRef).length;
      return [{ count }];
    }
    if (query.includes("INSERT INTO project_notification_deliveries")) {
      const [
        id,
        project_ref,
        channel,
        provider,
        recipient,
        subject,
        template_id,
        status,
        mode,
        idempotency_key,
        provider_message_id,
        error_message,
        metadataJson,
        created_at,
      ] = values as [
        string,
        string,
        "email" | "sms",
        string,
        string,
        string | null,
        string | null,
        StoredDelivery["status"],
        "live" | "dev_inbox",
        string | null,
        string | null,
        string | null,
        string,
        string,
      ];
      deliveries.push({
        id,
        project_ref,
        channel,
        provider,
        recipient,
        subject,
        template_id,
        status,
        mode,
        idempotency_key,
        provider_message_id,
        error_message,
        metadata: JSON.parse(metadataJson) as Record<string, unknown>,
        created_at,
      });
      return [];
    }
    if (query.includes("INSERT INTO project_notification_inbox")) {
      const [
        id,
        project_ref,
        channel,
        recipient,
        sender,
        subject,
        text_body,
        html_body,
        template_id,
        templateParamsJson,
        headersJson,
        metadataJson,
        created_at,
      ] = values as [
        string,
        string,
        "email" | "sms",
        string,
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
        string | null,
        string,
        string,
        string,
      ];
      inbox.push({
        id,
        project_ref,
        channel,
        recipient,
        sender,
        subject,
        text_body,
        html_body,
        template_id,
        template_params: templateParamsJson ? JSON.parse(templateParamsJson) : null,
        headers: JSON.parse(headersJson) as Record<string, unknown>,
        metadata: JSON.parse(metadataJson) as Record<string, unknown>,
        created_at,
      });
      return [];
    }
    if (query.includes("DELETE FROM project_notification_inbox")) {
      const [projectRef, ch1] = values as [string, string | null];
      const deleted: Array<{ id: string }> = [];
      for (let i = inbox.length - 1; i >= 0; i -= 1) {
        const item = inbox[i]!;
        if (item.project_ref === projectRef && (!ch1 || item.channel === ch1)) {
          deleted.push({ id: item.id });
          inbox.splice(i, 1);
        }
      }
      return deleted;
    }
    if (query.includes("FROM project_notification_inbox")) {
      const [projectRef, ch1, _ch2, rec1] = values as [string, string | null, string | null, string | null];
      return inbox
        .filter((item) => item.project_ref === projectRef && (!ch1 || item.channel === ch1) && (!rec1 || item.recipient === rec1))
        .slice()
        .reverse();
    }
    if (query.includes("FROM project_notification_deliveries")) {
      const [projectRef, ch1] = values as [string, string | null];
      return deliveries
        .filter((d) => d.project_ref === projectRef && (!ch1 || d.channel === ch1))
        .slice()
        .reverse();
    }
    return [];
  };

  const db = Object.assign(fn, {
    unsafe: async () => [],
  }) as unknown as SQL;

  return { db, deliveries, inbox };
}

describe("notification delivery service", () => {
  test("preview branches always intercept email and SMS into Dev Inbox even in live config", async () => {
    const fakeDb = createFakeNotificationDb();
    let egressCalls = 0;
    const previewProject = makeProject({
      config: {
        is_preview: true,
        notifications: {
          mode: "live",
          dev_inbox_enabled: false,
          email: { provider: "resend", from: "app@example.com" },
          sms: { provider: "tencent_cloud", sign_name: "Supa", template_id: "123", sms_sdk_app_id: "app1" },
        },
      },
    });
    const service = new NotificationDeliveryService({
      db: fakeDb.db,
      findProject: async () => previewProject,
      egressFetch: async () => {
        egressCalls += 1;
        return { status: 200, headers: {}, bodyText: "{}" };
      },
    });

    const emailReceipt = await service.sendEmail("tenant-notif", {
      to: "user@example.com",
      subject: "Verify account",
      text: "Code: 4242",
      idempotency_key: "email-idem-1",
    });
    expect(emailReceipt.intercepted_to_dev_inbox).toBe(true);
    expect(emailReceipt.status).toBe("intercepted");
    expect(emailReceipt.mode).toBe("dev_inbox");
    expect(emailReceipt.inbox_id).toBeTruthy();

    const replayReceipt = await service.sendEmail("tenant-notif", {
      to: "user@example.com",
      subject: "Verify account",
      text: "Code: 4242",
      idempotency_key: "email-idem-1",
    });
    expect(replayReceipt.idempotent_replay).toBe(true);
    expect(replayReceipt.notification_id).toBe(emailReceipt.notification_id);

    const smsReceipt = await service.sendSms("tenant-notif", {
      to: "+8613800138000",
      code: "654321",
    });
    expect(smsReceipt.intercepted_to_dev_inbox).toBe(true);
    expect(egressCalls).toBe(0);

    const inbox = await service.listInbox("tenant-notif");
    expect(inbox.length).toBe(2);
    const events = await service.listEvents("tenant-notif");
    expect(events[0]?.kind).toBe("notification");
    expect((await service.clearInbox("tenant-notif", { channel: "sms" })).deleted).toBe(1);
    expect((await service.listInbox("tenant-notif")).length).toBe(1);
  });

  test("dispatches live Resend email, Tencent SMS, and Aliyun SMS via egress proxy and enforces rate limit", async () => {
    const fakeDb = createFakeNotificationDb();
    const egressCalls: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
    const secrets = new Map<string, string>([
      ["email_api_key", "re_test_123"],
      ["tencent_secret_id", "tc-id"],
      ["tencent_secret_key", "tc-key"],
      ["aliyun_access_key_id", "ali-id"],
      ["aliyun_access_key_secret", "ali-secret"],
    ]);

    let currentProject = makeProject({
      config: {
        notifications: {
          mode: "live",
          dev_inbox_enabled: false,
          per_minute_limit: 4,
          recipient_per_hour_limit: 3,
          email: { provider: "resend", from: "app@example.com" },
          sms: {
            provider: "tencent_cloud",
            region: "ap-guangzhou",
            sign_name: "SupaCloud",
            template_id: "998877",
            sms_sdk_app_id: "14000001",
          },
        },
      },
    });

    const service = new NotificationDeliveryService({
      db: fakeDb.db,
      findProject: async () => currentProject,
      updateProjectConfig: async (_ref, nextConfig) => {
        currentProject = makeProject({ config: nextConfig });
        return currentProject;
      },
      upsertSecret: async (_ref, name, value) => {
        secrets.set(name, value);
      },
      hasSecret: async (_ref, name) => secrets.has(name),
      readSecret: async (_ref, name) => secrets.get(name) ?? null,
      egressFetch: async (_ref, url, init) => {
        const headers: Record<string, string> = {};
        if (init?.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
          for (const [k, v] of Object.entries(init.headers as Record<string, string>)) {
            headers[k.toLowerCase()] = v;
          }
        }
        egressCalls.push({ url, headers, body: String(init?.body ?? "") });
        if (url.includes("resend.com")) {
          return { status: 200, headers: {}, bodyText: JSON.stringify({ id: "re_msg_1" }) };
        }
        if (url.includes("tencentcloudapi.com")) {
          return {
            status: 200,
            headers: {},
            bodyText: JSON.stringify({
              Response: { RequestId: "tc-req-1", SendStatusSet: [{ Code: "Ok" }] },
            }),
          };
        }
        return {
          status: 200,
          headers: {},
          bodyText: JSON.stringify({ Code: "OK", BizId: "ali-biz-1" }),
        };
      },
      now: () => 1_700_000_000_000,
    });

    const emailRes = await service.sendEmail("tenant-notif", {
      to: "alice@example.com",
      subject: "Hello Live",
      html: "<p>Hi</p>",
    });
    expect(emailRes.status).toBe("succeeded");
    expect(emailRes.provider_message_id).toBe("re_msg_1");
    expect(egressCalls[0]?.url).toBe("https://api.resend.com/emails");
    expect(egressCalls[0]?.headers.authorization).toBe("Bearer re_test_123");

    const tencentRes = await service.sendSms("tenant-notif", {
      to: "+8613800138000",
      code: "123456",
    });
    expect(tencentRes.status).toBe("succeeded");
    expect(tencentRes.provider_message_id).toBe("tc-req-1");
    expect(egressCalls[1]?.headers.authorization).toContain("TC3-HMAC-SHA256");

    await service.updateConfig("tenant-notif", {
      sms: { provider: "aliyun", template_id: "SMS_123", aliyun_access_key_id: "ali-new-id" },
    });
    expect(secrets.get("aliyun_access_key_id")).toBe("ali-new-id");
    expect(JSON.stringify(currentProject.config)).not.toContain("ali-new-id");

    const aliyunRes = await service.sendSms("tenant-notif", {
      to: "+8613800138000",
      template_params: { code: "654321" },
    });
    expect(aliyunRes.provider_message_id).toBe("ali-biz-1");
    expect(egressCalls[2]?.url).toBe("https://dysmsapi.aliyuncs.com/");
    expect(egressCalls[2]?.body).toContain("SignatureMethod=HMAC-SHA1");

    // Third SMS + 1 email = 4 deliveries => hits project per_minute_limit=4 on next call
    await service.sendEmail("tenant-notif", {
      to: "bob@example.com",
      subject: "4th",
      text: "body",
    });
    await expect(
      service.sendEmail("tenant-notif", { to: "carol@example.com", subject: "5th", text: "body" }),
    ).rejects.toThrow(/rate limit exceeded/);
  });

  test("notification routes enforce capability token scope on send endpoints and management auth on admin endpoints", async () => {
    const sent: unknown[] = [];
    const app = createProjectNotificationRoutes({
      capabilitySecret: "test-cap-secret-123",
      requireProject: async (req) => {
        if (req.headers.get("authorization") === "Bearer admin-ok") return undefined;
        return { status: 401, body: { error: "Unauthorized" } };
      },
      service: {
        getConfig: async (ref) => ({
          project_ref: ref,
          config: notificationDeliveryInternals.normalizeProjectNotificationConfig({}),
          is_preview: false,
          effective_mode: "dev_inbox",
          secrets: {
            email_api_key_configured: false,
            smtp_password_configured: false,
            email_webhook_secret_configured: false,
            tencent_secret_id_configured: false,
            tencent_secret_key_configured: false,
            aliyun_access_key_id_configured: false,
            aliyun_access_key_secret_configured: false,
            sms_webhook_secret_configured: false,
          },
        }),
        updateConfig: async () => {
          throw new Error("unused");
        },
        sendEmail: async (ref, input) => {
          sent.push({ ref, input });
          return {
            notification_id: "notif_1",
            project_ref: ref,
            channel: "email",
            provider: "dev_inbox",
            recipient: String(input.to),
            mode: "dev_inbox",
            status: "intercepted",
            intercepted_to_dev_inbox: true,
            idempotent_replay: false,
            provider_message_id: null,
            inbox_id: "inbox_1",
            created_at: new Date().toISOString(),
          };
        },
        sendSms: async () => {
          throw new Error("unused");
        },
        listInbox: async () => [],
        clearInbox: async () => ({ deleted: 0 }),
        listDeliveries: async () => [],
        listEvents: async () => [],
      },
    });

    const notifToken = createPlatformCapability("test-cap-secret-123", {
      projectRef: "proj-a",
      subject: "fn-welcome",
      scopes: ["notifications"],
      ttlMs: 60_000,
    });
    const aiOnlyToken = createPlatformCapability("test-cap-secret-123", {
      projectRef: "proj-a",
      subject: "fn-ai",
      scopes: ["ai"],
      ttlMs: 60_000,
    });

    // Capability token accepted for sendEmail
    const okRes = await app.handle(new Request("http://localhost/v1/projects/proj-a/notifications/email", {
      method: "POST",
      headers: { "content-type": "application/json", "x-supacloud-capability": notifToken },
      body: JSON.stringify({ to: "u@example.com", subject: "Hi", text: "Hello" }),
    }));
    expect(okRes.status).toBe(200);
    expect(sent.length).toBe(1);

    // Wrong project rejected
    const wrongProj = await app.handle(new Request("http://localhost/v1/projects/proj-b/notifications/email", {
      method: "POST",
      headers: { "content-type": "application/json", "x-supacloud-capability": notifToken },
      body: JSON.stringify({ to: "u@example.com", subject: "Hi", text: "Hello" }),
    }));
    expect(wrongProj.status).toBe(401);

    // Wrong scope rejected
    const wrongScope = await app.handle(new Request("http://localhost/v1/projects/proj-a/notifications/email", {
      method: "POST",
      headers: { "content-type": "application/json", "x-supacloud-capability": aiOnlyToken },
      body: JSON.stringify({ to: "u@example.com", subject: "Hi", text: "Hello" }),
    }));
    expect(wrongScope.status).toBe(401);

    // Capability token NOT accepted for /config or /inbox
    const configDenied = await app.handle(new Request("http://localhost/v1/projects/proj-a/notifications/config", {
      method: "GET",
      headers: { "x-supacloud-capability": notifToken },
    }));
    expect(configDenied.status).toBe(401);

    const configAllowed = await app.handle(new Request("http://localhost/v1/projects/proj-a/notifications/config", {
      method: "GET",
      headers: { authorization: "Bearer admin-ok" },
    }));
    expect(configAllowed.status).toBe(200);
    expect(config.platformCapabilitySecret.length).toBeGreaterThan(0);
  });
});
