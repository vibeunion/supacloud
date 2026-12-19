import { describe, expect, test } from "bun:test";
import {
  AiBindingController,
  AuditBindingController,
  BrowserBindingController,
  ComplianceBindingController,
  ConnectionsBindingController,
  ContentBindingController,
  CrdtBindingController,
  DocumentsBindingController,
  FlagsBindingController,
  InboundEmailBindingController,
  LocksBindingController,
  MediaBindingController,
  MeteringBindingController,
  ModerationBindingController,
  NotificationsBindingController,
  PgredisBindingController,
  PgredisBindingError,
  PlatformBindingError,
  RtcBindingController,
  SandboxBindingController,
  SearchBindingController,
  SyncBindingController,
  runWithPlatformBindings,
} from "./internal-bindings";

describe("PgredisBindingController", () => {
  test("routes a stable facade through the current tenant context", async () => {
    const calls: Array<{ url: string; authorization: string; body: unknown }> = [];
    const controller = new PgredisBindingController(async (input, init) => {
      calls.push({
        url: input,
        authorization: String(new Headers(init?.headers).get("authorization")),
        body: JSON.parse(String(init?.body)),
      });
      return Response.json({ value: calls.at(-1)?.body });
    });
    await controller.run({
      baseUrl: "http://pgredis-runtime/",
      capabilityToken: "tenant-capability-a",
      timeoutMs: 100,
    }, async () => {
      expect(await controller.facade.get("key")).toEqual({ op: "get", key: "key" });
    });
    await expect(controller.facade.get("key")).rejects.toBeInstanceOf(PgredisBindingError);

    await controller.run({
      baseUrl: "http://pgredis-runtime",
      capabilityToken: "tenant-capability-b",
      timeoutMs: 100,
    }, async () => {
      await controller.facade.set("key", { tenant: "b" }, 500);
    });
    expect(calls.at(-1)).toMatchObject({
      url: "http://pgredis-runtime/internal/v1/cache",
      authorization: "Bearer tenant-capability-b",
    });
  });

  test("exposes batch reads and writes through the same facade", async () => {
    const bodies: unknown[] = [];
    const controller = new PgredisBindingController(async (_input, init) => {
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (body.op === "mget") return Response.json({ values: body.keys.map((key: string) => `value:${key}`) });
      return Response.json({ written: body.entries.length });
    });

    await controller.run({
      baseUrl: "http://pgredis-runtime",
      capabilityToken: "tenant-capability-a",
      timeoutMs: 100,
    }, async () => {
      expect(await controller.facade.mget(["a", "b"])).toEqual(["value:a", "value:b"]);
      expect(await controller.facade.mset([{ key: "a", value: 1 }], 500)).toBe(1);
    });

    expect(bodies).toEqual([
      { op: "mget", keys: ["a", "b"] },
      { op: "mset", entries: [{ key: "a", value: 1 }], ttlMs: 500 },
    ]);
  });

  test("rejects detached work after its request context closes", async () => {
    const controller = new PgredisBindingController(async () => Response.json({ value: "unexpected" }));
    let detached: Promise<unknown> | undefined;

    await controller.run({
      baseUrl: "http://pgredis-runtime",
      capabilityToken: "tenant-capability-a",
      timeoutMs: 100,
    }, async () => {
      detached = Bun.sleep(10).then(() => controller.facade.get("late"));
    });

    await expect(detached).rejects.toBeInstanceOf(PgredisBindingError);
  });

  test("routes SupaCloud.ai and SupaCloud.notifications capability bindings cleanly", async () => {
    const requests: Array<{ url: string; capability: string | null; body: unknown }> = [];
    const fetchMock = async (input: string, init?: RequestInit) => {
      requests.push({
        url: input,
        capability: new Headers(init?.headers).get("x-supacloud-capability"),
        body: JSON.parse(String(init?.body)),
      });
      if (input.endsWith("/ai/chat/completions") && (JSON.parse(String(init?.body)) as { stream?: boolean }).stream) {
        return new Response("data: {\"choices\":[]}\n\ndata: [DONE]\n\n", {
          headers: { "content-type": "text/event-stream" },
        });
      }
      return Response.json({ ok: true, url: input });
    };

    const ai = new AiBindingController(fetchMock);
    const notifications = new NotificationsBindingController(fetchMock);

    await expect(ai.facade.chat({ messages: [{ role: "user", content: "hi" }] })).rejects.toBeInstanceOf(
      PlatformBindingError,
    );

    await ai.run({
      managementApiUrl: "http://127.0.0.1:9090/",
      projectRef: "tenant-x",
      capabilityToken: "cap-ai-1",
      aiEnabled: true,
      timeoutMs: 5000,
    }, async () => {
      const chatRes = await ai.facade.chat({ messages: [{ role: "user", content: "hi" }] });
      expect(chatRes).toEqual({ ok: true, url: "http://127.0.0.1:9090/v1/projects/tenant-x/ai/chat/completions" });

      const streamRes = await ai.facade.chat({ stream: true, messages: [{ role: "user", content: "hi" }] });
      expect(streamRes).toBeInstanceOf(Response);
      expect(await (streamRes as Response).text()).toContain("data: [DONE]");

      await ai.facade.embeddings({ input: "vectorize" });
    });

    await notifications.run({
      managementApiUrl: "http://127.0.0.1:9090",
      projectRef: "tenant-x",
      capabilityToken: "cap-notif-1",
      notificationsEnabled: false,
      timeoutMs: 5000,
    }, async () => {
      await expect(
        notifications.facade.sendEmail({ to: "u@example.com", subject: "Blocked", text: "nope" }),
      ).rejects.toBeInstanceOf(PlatformBindingError);
    });

    await notifications.run({
      managementApiUrl: "http://127.0.0.1:9090",
      projectRef: "tenant-x",
      capabilityToken: "cap-notif-1",
      notificationsEnabled: true,
      timeoutMs: 5000,
    }, async () => {
      await notifications.facade.sendEmail({ to: "u@example.com", subject: "Hi", text: "Hello" });
      await notifications.facade.sendSms({ to: "+8613800138000", code: "123456" });
    });

    expect(requests.map((r) => [r.url, r.capability])).toEqual([
      ["http://127.0.0.1:9090/v1/projects/tenant-x/ai/chat/completions", "cap-ai-1"],
      ["http://127.0.0.1:9090/v1/projects/tenant-x/ai/chat/completions", "cap-ai-1"],
      ["http://127.0.0.1:9090/v1/projects/tenant-x/ai/embeddings", "cap-ai-1"],
      ["http://127.0.0.1:9090/v1/projects/tenant-x/notifications/email", "cap-notif-1"],
      ["http://127.0.0.1:9090/v1/projects/tenant-x/notifications/sms", "cap-notif-1"],
    ]);

    const runtimeSupaCloud = (globalThis as { SupaCloud?: Record<string, unknown> }).SupaCloud;
    expect(runtimeSupaCloud).toBeDefined();
    expect(Object.isFrozen(runtimeSupaCloud)).toBe(true);
    expect(typeof runWithPlatformBindings).toBe("function");
  });

  test("routes SupaCloud.ratelimit and SupaCloud.captcha facades through active request context", async () => {
    const calls: Array<{ url: string; body: unknown }> = [];
    const controller = new PgredisBindingController(async (input, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push({ url: input, body });
      if (input.endsWith("/internal/v1/ratelimit")) {
        return Response.json({
          allowed: true,
          limit: 10,
          count: 1,
          remaining: 9,
          resetAt: "2026-12-08T16:00:00.000Z",
          retryAfterMs: 0,
        });
      }
      return Response.json({ verified: true, provider: "turnstile" });
    });

    await controller.run({
      baseUrl: "http://pgredis-runtime",
      capabilityToken: "cap-all",
      captchaEndpoint: "http://127.0.0.1:9090/v1/projects/proj_a/internal/captcha/verify",
      captchaToken: "master-tok",
      timeoutMs: 100,
    }, async () => {
      const rl = await controller.ratelimitFacade.fixedWindow("user:u1", { limit: 10, windowMs: 60_000 });
      expect(rl.allowed).toBe(true);
      const cap = await controller.captchaFacade.verify({ provider: "turnstile", token: "tok" });
      expect(cap.verified).toBe(true);
    });

    expect(calls[0]?.url).toBe("http://pgredis-runtime/internal/v1/ratelimit");
    expect(calls[1]?.url).toBe("http://127.0.0.1:9090/v1/projects/proj_a/internal/captcha/verify");
  });

  test("routes documents, media, search, locks, and flags facades and freezes globalThis.SupaCloud", async () => {
    const urls: string[] = [];
    const fetchMock = async (input: string) => {
      urls.push(input);
      if (input.endsWith("/documents/render")) {
        return new Response("%PDF-1.4\n", { headers: { "content-type": "application/pdf" } });
      }
      return Response.json({ ok: true });
    };

    const docs = new DocumentsBindingController(fetchMock);
    const media = new MediaBindingController(fetchMock);
    const search = new SearchBindingController(fetchMock);
    const locks = new LocksBindingController(fetchMock);
    const flags = new FlagsBindingController(fetchMock);

    const cfg = {
      managementApiUrl: "http://127.0.0.1:9090",
      projectRef: "tenant-stage4",
      capabilityToken: "cap-wave1",
      documentsEnabled: true,
      mediaEnabled: true,
      searchEnabled: true,
      locksEnabled: true,
      flagsEnabled: true,
      timeoutMs: 5000,
    };

    await docs.run(cfg, async () => {
      const res = await docs.facade.render({ format: "markdown", source: "# Hi" });
      expect(res).toBeInstanceOf(Response);
    });
    await media.run(cfg, async () => {
      await media.facade.scan({ bucket: "u", path: "a.png" });
      await media.facade.submitJob({ bucket: "u", path: "a.png" });
    });
    await search.run(cfg, async () => {
      await search.facade.query("kb", { query: "pgvector" });
      await search.facade.index("kb", [{ source_id: "1", content: "hello" }]);
    });
    await locks.run(cfg, async () => {
      await locks.facade.acquire({ key: "order:1" });
      await locks.facade.idempotencyBegin({ key: "idem:1", request_hash: "abc" });
    });
    await flags.run(cfg, async () => {
      await flags.facade.evaluate({ key: "beta" });
    });

    expect(urls).toEqual([
      "http://127.0.0.1:9090/v1/projects/tenant-stage4/documents/render",
      "http://127.0.0.1:9090/v1/projects/tenant-stage4/media-pipeline/scan",
      "http://127.0.0.1:9090/v1/projects/tenant-stage4/media-pipeline/jobs",
      "http://127.0.0.1:9090/v1/projects/tenant-stage4/search/collections/kb/query",
      "http://127.0.0.1:9090/v1/projects/tenant-stage4/search/collections/kb/index",
      "http://127.0.0.1:9090/v1/projects/tenant-stage4/locks/acquire",
      "http://127.0.0.1:9090/v1/projects/tenant-stage4/idempotency/begin",
      "http://127.0.0.1:9090/v1/projects/tenant-stage4/flags/evaluate",
    ]);

    const runtimeSupaCloud = (globalThis as { SupaCloud?: Record<string, unknown> }).SupaCloud;
    expect(runtimeSupaCloud).toBeDefined();
    for (const key of ["pgredis", "ratelimit", "captcha", "ai", "notifications", "documents", "media", "search", "locks", "flags", "content", "metering", "compliance", "browser", "audit"]) {
      expect(runtimeSupaCloud?.[key]).toBeDefined();
    }
  });

  test("routes content, metering, and compliance facades through active request context", async () => {
    const calls: Array<{ url: string; capability: string | null }> = [];
    const fetchMock = async (input: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: input, capability: headers.get("x-supacloud-capability") });
      if (input.endsWith("/content/og-card")) {
        return new Response("<svg/>", { headers: { "content-type": "image/svg+xml" } });
      }
      return Response.json({ ok: true });
    };

    const content = new ContentBindingController(fetchMock);
    const metering = new MeteringBindingController(fetchMock);
    const compliance = new ComplianceBindingController(fetchMock);

    const cfg = {
      managementApiUrl: "http://127.0.0.1:9090",
      projectRef: "tenant-wave2",
      capabilityToken: "cap-wave2",
      contentEnabled: true,
      meteringEnabled: true,
      complianceEnabled: true,
      timeoutMs: 5000,
    };

    await content.run(cfg, async () => {
      await content.facade.extract({ url: "https://example.com" });
      const ogRes = await content.facade.ogCard({ title: "Hello" });
      expect(ogRes).toBeInstanceOf(Response);
    });

    await metering.run(cfg, async () => {
      await metering.facade.record({ subject_id: "org_1", feature_key: "seats", quantity: 1 });
      await metering.facade.check({ subject_id: "org_1", feature_key: "seats", quantity: 1 });
      await metering.facade.consume({ subject_id: "org_1", feature_key: "seats", quantity: 1 });
    });

    await compliance.run({ ...cfg, complianceEnabled: false }, async () => {
      await expect(
        compliance.facade.redactPii({ text: "test@example.com" }),
      ).rejects.toBeInstanceOf(PlatformBindingError);
    });

    await compliance.run(cfg, async () => {
      await compliance.facade.redactPii({ text: "test@example.com" });
    });

    expect(calls).toEqual([
      { url: "http://127.0.0.1:9090/v1/projects/tenant-wave2/content/extract", capability: "cap-wave2" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-wave2/content/og-card", capability: "cap-wave2" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-wave2/metering/events", capability: "cap-wave2" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-wave2/metering/check", capability: "cap-wave2" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-wave2/metering/consume", capability: "cap-wave2" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-wave2/compliance/pii/redact", capability: "cap-wave2" },
    ]);
  });

  test("routes browser, audit, documents.parse/ingest, and notifications.sendPush facades cleanly", async () => {
    const calls: Array<{ url: string; capability: string | null }> = [];
    const fetchMock = async (input: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      calls.push({ url: input, capability: headers.get("x-supacloud-capability") });
      if (input.endsWith("/browser/screenshot")) {
        return new Response(new Uint8Array([137, 80, 78, 71]), { headers: { "content-type": "image/png" } });
      }
      if (input.endsWith("/browser/pdf")) {
        return new Response("%PDF-1.4\n", { headers: { "content-type": "application/pdf" } });
      }
      return Response.json({ ok: true });
    };

    const docs = new DocumentsBindingController(fetchMock);
    const notif = new NotificationsBindingController(fetchMock);
    const browser = new BrowserBindingController(fetchMock);
    const audit = new AuditBindingController(fetchMock);

    const cfg = {
      managementApiUrl: "http://127.0.0.1:9090",
      projectRef: "tenant-w3",
      capabilityToken: "cap-w3",
      documentsEnabled: true,
      notificationsEnabled: true,
      browserEnabled: true,
      auditEnabled: true,
      timeoutMs: 5000,
    };

    await docs.run(cfg, async () => {
      await docs.facade.parse({ filename: "a.md", content_base64: "Iw==" });
      await docs.facade.ingest({ collection: "kb", filename: "a.md", content_base64: "Iw==" });
    });
    await notif.run(cfg, async () => {
      await notif.facade.sendPush({ to_user_id: "u1", title: "Hi", body: "Msg" });
    });
    await browser.run(cfg, async () => {
      const shot = await browser.facade.screenshot({ url: "https://example.com" });
      expect(shot).toBeInstanceOf(Response);
      const pdf = await browser.facade.pdf({ url: "https://example.com" });
      expect(pdf).toBeInstanceOf(Response);
      await browser.facade.scrape({ url: "https://example.com" });
    });
    await audit.run(cfg, async () => {
      await audit.facade.record({ actor: "svc", action: "user.export", resource_type: "user", resource_id: "u1" });
    });

    expect(calls).toEqual([
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w3/documents/parse", capability: "cap-w3" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w3/documents/ingest", capability: "cap-w3" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w3/notifications/push", capability: "cap-w3" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w3/browser/screenshot", capability: "cap-w3" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w3/browser/pdf", capability: "cap-w3" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w3/browser/scrape", capability: "cap-w3" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w3/audit-sinks/record", capability: "cap-w3" },
    ]);
  });

  test("Wave 4 bindings route sandbox, connections, crdt, sync, rtc, notifications.trigger, and ai.renderPrompt", async () => {
    const calls: Array<{ url: string; method: string; capability: string | null }> = [];
    const fetchMock = async (input: string, init?: RequestInit) => {
      calls.push({
        url: input,
        method: init?.method ?? "GET",
        capability: new Headers(init?.headers).get("x-supacloud-capability"),
      });
      return Response.json({ ok: true });
    };

    const ai = new AiBindingController(fetchMock);
    const notif = new NotificationsBindingController(fetchMock);
    const sandbox = new SandboxBindingController(fetchMock);
    const connections = new ConnectionsBindingController(fetchMock);
    const crdt = new CrdtBindingController(fetchMock);
    const sync = new SyncBindingController(fetchMock);
    const rtc = new RtcBindingController(fetchMock);

    const cfg = {
      managementApiUrl: "http://127.0.0.1:9090",
      projectRef: "tenant-w4",
      capabilityToken: "cap-w4",
      aiEnabled: true,
      notificationsEnabled: true,
      sandboxEnabled: true,
      connectionsEnabled: true,
      crdtEnabled: true,
      syncEnabled: true,
      rtcEnabled: true,
      timeoutMs: 5000,
    };

    await ai.run(cfg, async () => {
      await ai.facade.renderPrompt("welcome", { variables: { name: "Ada" } });
    });
    await notif.run(cfg, async () => {
      await notif.facade.trigger({ user_id: "u1", title: "Hello", body: "World" });
      await notif.facade.listInApp({ user_id: "u1", unread_only: true });
      await notif.facade.getUnreadCount("u1");
      await notif.facade.markInAppRead({ user_id: "u1", mark_all: true });
    });
    await sandbox.run(cfg, async () => {
      await sandbox.facade.exec({ language: "python", code: "print(1)" });
    });
    await connections.run(cfg, async () => {
      await connections.facade.getAccessToken({ user_id: "u1", provider_key: "github" });
      await connections.facade.proxy({ user_id: "u1", provider_key: "github", url: "https://api.github.com/user" });
    });
    await crdt.run(cfg, async () => {
      await crdt.facade.getRoom("room-1", 2);
      await crdt.facade.applyUpdate("room-1", { client_id: "c1", operations: [{ key: "k", value: "v" }] });
    });
    await sync.run(cfg, async () => {
      await sync.facade.pull("tasks_v1", { since_cursor: "10" });
      await sync.facade.ackCheckpoint({ client_id: "cli-1", shape_key: "tasks_v1", last_cursor: "20" });
    });
    await rtc.run(cfg, async () => {
      await rtc.facade.issueTurnCredentials({ user_id: "u1" });
      await rtc.facade.issueRoomToken({ room_name: "standup", participant_identity: "u1" });
      await rtc.facade.ingestRecording({ room_name: "standup", bucket: "rec", path: "a.ogg" });
    });

    expect(calls).toEqual([
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w4/ai/prompts/welcome/render", method: "POST", capability: "cap-w4" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w4/notifications/trigger", method: "POST", capability: "cap-w4" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w4/notifications/in-app?user_id=u1&unread_only=true", method: "GET", capability: "cap-w4" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w4/notifications/in-app/unread-count?user_id=u1", method: "GET", capability: "cap-w4" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w4/notifications/in-app/read", method: "POST", capability: "cap-w4" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w4/sandbox/exec", method: "POST", capability: "cap-w4" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w4/connections/token", method: "POST", capability: "cap-w4" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w4/connections/proxy", method: "POST", capability: "cap-w4" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w4/crdt/rooms/room-1?since_seq=2", method: "GET", capability: "cap-w4" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w4/crdt/rooms/room-1/updates", method: "POST", capability: "cap-w4" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w4/sync/shapes/tasks_v1/pull", method: "POST", capability: "cap-w4" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w4/sync/checkpoints", method: "POST", capability: "cap-w4" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w4/rtc/turn-credentials", method: "POST", capability: "cap-w4" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w4/rtc/tokens", method: "POST", capability: "cap-w4" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-w4/rtc/recordings/ingest", method: "POST", capability: "cap-w4" },
    ]);
  });

  test("Closing bindings route inboundEmail and moderation with capability enforcement and PUT support", async () => {
    const calls: Array<{ url: string; method: string; capability: string | null }> = [];
    const fetchMock = async (input: string, init?: RequestInit) => {
      calls.push({
        url: input,
        method: init?.method ?? "GET",
        capability: new Headers(init?.headers).get("x-supacloud-capability"),
      });
      return Response.json({ ok: true });
    };

    const inboundEmail = new InboundEmailBindingController(fetchMock);
    const moderation = new ModerationBindingController(fetchMock);

    const cfg = {
      managementApiUrl: "http://127.0.0.1:9090",
      projectRef: "tenant-close",
      capabilityToken: "cap-close",
      inboundEmailEnabled: true,
      moderationEnabled: true,
      timeoutMs: 5000,
    };

    await inboundEmail.run(cfg, async () => {
      await inboundEmail.facade.listRoutes();
      await inboundEmail.facade.upsertRoute({ route_name: "support", recipient_pattern: "support@acme.example" });
      await inboundEmail.facade.ingest({ from: "a@b.c", to: ["support@acme.example"], subject: "hi" });
      await inboundEmail.facade.listMessages({ status: "failed", limit: 10 });
      await inboundEmail.facade.replay("em-1");
    });

    await moderation.run({ ...cfg, moderationEnabled: false }, async () => {
      await expect(moderation.facade.check({ text: "hi" })).rejects.toBeInstanceOf(PlatformBindingError);
    });

    await moderation.run(cfg, async () => {
      await moderation.facade.getPolicy();
      await moderation.facade.updatePolicy({ block_pii: true });
      await moderation.facade.check({ text: "hello" });
      await moderation.facade.listReviewQueue({ status: "pending" });
      await moderation.facade.resolveReviewItem("item-1", { resolution: "approve" });
    });

    expect(calls).toEqual([
      { url: "http://127.0.0.1:9090/v1/projects/tenant-close/inbound-email/routes", method: "GET", capability: "cap-close" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-close/inbound-email/routes", method: "PUT", capability: "cap-close" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-close/inbound-email/ingest", method: "POST", capability: "cap-close" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-close/inbound-email/messages?status=failed&limit=10", method: "GET", capability: "cap-close" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-close/inbound-email/messages/em-1/replay", method: "POST", capability: "cap-close" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-close/moderation/policy", method: "GET", capability: "cap-close" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-close/moderation/policy", method: "PUT", capability: "cap-close" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-close/moderation/check", method: "POST", capability: "cap-close" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-close/moderation/review-queue?status=pending", method: "GET", capability: "cap-close" },
      { url: "http://127.0.0.1:9090/v1/projects/tenant-close/moderation/review-queue/item-1/resolve", method: "POST", capability: "cap-close" },
    ]);

    const runtimeSupaCloud = (globalThis as { SupaCloud?: Record<string, unknown> }).SupaCloud;
    expect(runtimeSupaCloud?.inboundEmail).toBeDefined();
    expect(runtimeSupaCloud?.moderation).toBeDefined();
  });

  test("routes SupaCloud.locks directly to Rust data-gateway when locksApiUrl is configured", async () => {
    const urls: string[] = [];
    const fetchMock = async (input: string) => {
      urls.push(input);
      return Response.json({ ok: true });
    };
    const locks = new LocksBindingController(fetchMock);
    const flags = new FlagsBindingController(fetchMock);
    const cfg = {
      managementApiUrl: "http://127.0.0.1:9090/",
      locksApiUrl: "http://127.0.0.1:9112/",
      projectRef: "vxmnblbzsxzutzrjntyu",
      capabilityToken: "cap-locks-rust",
      locksEnabled: true,
      flagsEnabled: true,
      timeoutMs: 5000,
    };
    await locks.run(cfg, async () => {
      await locks.facade.acquire({ key: "order:42" });
      await locks.facade.idempotencyBegin({ key: "idem:42", request_hash: "sha256-hash" });
    });
    await flags.run(cfg, async () => {
      await flags.facade.evaluate({ key: "rust_gateway" });
    });
    expect(urls).toEqual([
      "http://127.0.0.1:9112/v1/projects/vxmnblbzsxzutzrjntyu/locks/acquire",
      "http://127.0.0.1:9112/v1/projects/vxmnblbzsxzutzrjntyu/idempotency/begin",
      "http://127.0.0.1:9090/v1/projects/vxmnblbzsxzutzrjntyu/flags/evaluate",
    ]);
  });
});
