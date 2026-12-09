import { createHash, createHmac, createSign, generateKeyPairSync } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectInboundWebhookRoutes } from "../../src/routes/project-inbound-webhooks";
import {
  InboundWebhookService,
  inboundWebhookInternals,
} from "../../src/services/inbound-webhook.service";

function makeProject(): Project {
  return {
    id: "proj-inwh-1",
    ref: "tenant-inwh",
    organization_id: null,
    name: "Webhook Project",
    db_name: "supa_tenant_inwh",
    db_user: "supa_tenant_inwh",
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
  };
}

describe("inbound webhook gateway service", () => {
  test("verifies signatures across Stripe, GitHub, Slack, Standard Webhooks, Feishu, DingTalk, and WeChat Pay", () => {
    const nowMs = 1_700_000_000_000;
    const nowSec = Math.floor(nowMs / 1000);
    const rawBody = '{\n  "id": "evt_1",\n  "type": "payment_intent.succeeded"\n}';
    const secret = "whsec_secret_test_123";

    // Stripe
    const stripeSig = createHmac("sha256", secret).update(`${nowSec}.${rawBody}`).digest("hex");
    expect(
      inboundWebhookInternals.verifyInboundSignature({
        provider: "stripe",
        secret,
        rawBody,
        headers: { "stripe-signature": `t=${nowSec},v1=${stripeSig}` },
        nowMs,
      }).valid,
    ).toBe(true);
    expect(() =>
      inboundWebhookInternals.verifyInboundSignature({
        provider: "stripe",
        secret,
        rawBody,
        headers: { "stripe-signature": `t=${nowSec - 1000},v1=${stripeSig}` },
        nowMs,
      }),
    ).toThrow(/replay/);

    // GitHub
    const ghSig = `sha256=${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
    expect(
      inboundWebhookInternals.verifyInboundSignature({
        provider: "github",
        secret,
        rawBody,
        headers: { "x-hub-signature-256": ghSig },
        nowMs,
      }).valid,
    ).toBe(true);

    // Slack
    const slackSig = `v0=${createHmac("sha256", secret).update(`v0:${nowSec}:${rawBody}`).digest("hex")}`;
    expect(
      inboundWebhookInternals.verifyInboundSignature({
        provider: "slack",
        secret,
        rawBody,
        headers: { "x-slack-request-timestamp": String(nowSec), "x-slack-signature": slackSig },
        nowMs,
      }).valid,
    ).toBe(true);

    // Standard Webhooks
    const stdKey = Buffer.from("super-standard-secret-bytes");
    const stdSecret = `whsec_${stdKey.toString("base64")}`;
    const stdSig = createHmac("sha256", stdKey).update(`msg_1.${nowSec}.${rawBody}`).digest("base64");
    expect(
      inboundWebhookInternals.verifyInboundSignature({
        provider: "standard_webhooks",
        secret: stdSecret,
        rawBody,
        headers: {
          "webhook-id": "msg_1",
          "webhook-timestamp": String(nowSec),
          "webhook-signature": `v1,${stdSig}`,
        },
        nowMs,
      }).valid,
    ).toBe(true);

    // Feishu
    const feishuSig = createHash("sha256").update(`${nowSec}n1${secret}${rawBody}`).digest("hex");
    expect(
      inboundWebhookInternals.verifyInboundSignature({
        provider: "feishu",
        secret,
        rawBody,
        headers: {
          "x-lark-request-timestamp": String(nowSec),
          "x-lark-request-nonce": "n1",
          "x-lark-signature": feishuSig,
        },
        nowMs,
      }).valid,
    ).toBe(true);

    // DingTalk
    const dtSign = createHmac("sha256", secret).update(`${nowMs}\n${secret}`).digest("base64");
    expect(
      inboundWebhookInternals.verifyInboundSignature({
        provider: "dingtalk",
        secret,
        rawBody,
        headers: { timestamp: String(nowMs), sign: dtSign },
        nowMs,
      }).valid,
    ).toBe(true);

    // WeChat Pay RSA-SHA256
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const signer = createSign("RSA-SHA256");
    signer.update(`${nowSec}\nwc-nonce\n${rawBody}\n`);
    const wcSig = signer.sign(privateKey, "base64");
    expect(
      inboundWebhookInternals.verifyInboundSignature({
        provider: "wechat_pay",
        secret: publicKey.export({ type: "spki", format: "pem" }).toString(),
        rawBody,
        headers: {
          "wechatpay-timestamp": String(nowSec),
          "wechatpay-nonce": "wc-nonce",
          "wechatpay-signature": wcSig,
        },
        nowMs,
      }).valid,
    ).toBe(true);
  });

  test("preserves exact raw body bytes on HTTP ingress, buffers to PGMQ, deduplicates, and replays", async () => {
    const endpoints = new Map<string, Record<string, unknown>>();
    const events: Array<Record<string, unknown>> = [];
    const secrets = new Map<string, string>();
    const enqueued: Array<{ queue: string; payload: Record<string, unknown> }> = [];
    const nowMs = 1_700_000_000_000;

    const dbFn = async (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown[]> => {
      const query = strings.join("?");
      if (query.includes("INSERT INTO project_inbound_webhook_endpoints")) {
        const [
          id,
          project_ref,
          name,
          provider,
          target_function,
          pgmq_queue,
          secret_name,
          signature_header,
          tolerance_seconds,
          enabled,
        ] = values as [string, string, string, string, string | null, string, string, string | null, number, boolean];
        const row = {
          id,
          project_ref,
          name,
          provider,
          target_function,
          pgmq_queue,
          secret_name,
          signature_header,
          tolerance_seconds,
          enabled,
          created_at: "2026-01-01T00:00:00.000Z",
          updated_at: "2026-01-01T00:00:00.000Z",
        };
        endpoints.set(id, row);
        return [row];
      }
      if (query.includes("FROM project_inbound_webhook_endpoints") && query.includes("AND id =")) {
        const [, id] = values as [string, string];
        const found = endpoints.get(id);
        return found ? [found] : [];
      }
      if (query.includes("FROM project_inbound_webhook_events") && query.includes("external_event_id =")) {
        const [, endpointId, extId] = values as [string, string, string];
        return events.filter((e) => e.endpoint_id === endpointId && e.external_event_id === extId);
      }
      if (query.includes("INSERT INTO project_inbound_webhook_events")) {
        const [
          id,
          project_ref,
          endpoint_id,
          provider,
          external_event_id,
          event_type,
          headersJson,
          raw_body,
          payloadJson,
        ] = values as [string, string, string, string, string | null, string, string, string, string | null];
        events.push({
          id,
          project_ref,
          endpoint_id,
          provider,
          external_event_id,
          event_type,
          headers: JSON.parse(headersJson),
          raw_body,
          payload: payloadJson ? JSON.parse(payloadJson) : null,
          signature_valid: true,
          status: "queued",
          error_message: null,
          received_at: "2026-01-01T00:00:00.000Z",
          processed_at: null,
        });
        return [];
      }
      if (query.includes("JOIN project_inbound_webhook_endpoints")) {
        const [, eventId] = values as [string, string];
        const evt = events.find((e) => e.id === eventId);
        if (!evt) return [];
        const ep = endpoints.get(String(evt.endpoint_id));
        return [{ ...evt, pgmq_queue: ep?.pgmq_queue, target_function: ep?.target_function }];
      }
      if (query.includes("FROM project_inbound_webhook_events")) {
        return events.slice().reverse();
      }
      return [];
    };

    const service = new InboundWebhookService({
      db: Object.assign(dbFn, { unsafe: async () => [] }) as unknown as SQL,
      findProject: async () => makeProject(),
      upsertSecret: async (_ref, name, val) => {
        secrets.set(name, val);
      },
      readSecret: async (_ref, name) => secrets.get(name) ?? null,
      enqueuePgmq: async (queue, payload) => {
        enqueued.push({ queue, payload });
      },
      now: () => nowMs,
    });

    const ep = await service.upsertEndpoint("tenant-inwh", {
      id: "ep_stripe",
      name: "stripe-prod",
      provider: "stripe",
      signing_secret: "whsec_live_123",
      target_function: "handle-stripe",
    });

    const routes = createProjectInboundWebhookRoutes({
      service,
      requireProject: async () => undefined,
    });

    // Pretty-printed JSON with intentional whitespace — verify raw bytes are NOT altered
    const rawBody = '{\n  "id": "evt_stripe_99",\n  "type": "invoice.paid"\n}';
    const ts = Math.floor(nowMs / 1000);
    const sig = createHmac("sha256", "whsec_live_123").update(`${ts}.${rawBody}`).digest("hex");

    const res1 = await routes.handle(new Request(`http://localhost/v1/projects/tenant-inwh/inbound-webhooks/receive/${ep.id}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": `t=${ts},v1=${sig}`,
      },
      body: rawBody,
    }));
    expect(res1.status).toBe(200);
    const body1 = await res1.json() as { accepted: boolean; duplicate: boolean; event_id: string };
    expect(body1.accepted).toBe(true);
    expect(body1.duplicate).toBe(false);
    expect(enqueued.length).toBe(1);
    expect(enqueued[0]?.payload.target_function).toBe("handle-stripe");

    // Replay same event_id -> deduped cleanly
    const res2 = await routes.handle(new Request(`http://localhost/v1/projects/tenant-inwh/inbound-webhooks/receive/${ep.id}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": `t=${ts},v1=${sig}`,
      },
      body: rawBody,
    }));
    const body2 = await res2.json() as { duplicate: boolean; event_id: string };
    expect(body2.duplicate).toBe(true);
    expect(body2.event_id).toBe(body1.event_id);
    expect(enqueued.length).toBe(1);

    // Invalid signature -> 401
    const badRes = await routes.handle(new Request(`http://localhost/v1/projects/tenant-inwh/inbound-webhooks/receive/${ep.id}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "stripe-signature": `t=${ts},v1=deadbeef`,
      },
      body: rawBody,
    }));
    expect(badRes.status).toBe(401);

    await service.replayEvent("tenant-inwh", body1.event_id);
    expect(enqueued.length).toBe(2);
    expect(enqueued[1]?.payload.replay).toBe(true);
  });
});
