import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import {
  decryptEnvelope,
  encryptEnvelope,
  HttpExternalKmsProvider,
  isEnvelopeSecret,
  KmsEnvelopeError,
  LocalKmsKeyProvider,
  parseEnvelopeSecret,
  rewrapEnvelope,
} from "../../src/utils/kms-envelope";
import {
  encryptSecretWithKey,
  isEncryptedSecret,
} from "../../src/utils/secret-crypto-core";
import { KmsService } from "../../src/services/kms.service";

const KEY_V1 = "master-key-version-1-0123456789abcdef";
const KEY_V2 = "master-key-version-2-0123456789abcdef";

function createMockDb() {
  const auditLogs: Array<Record<string, unknown>> = [];
  const keys: Array<Record<string, unknown>> = [];
  const controlSecrets: Array<Record<string, unknown>> = [];
  const projectSecrets: Array<Record<string, unknown>> = [];

  const db = Object.assign(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = strings.join("?").replaceAll(/\s+/g, " ").trim();
      if (query.startsWith("INSERT INTO kms_audit_logs")) {
        auditLogs.push({
          project_ref: values[0],
          operation: values[1],
          key_id: values[2],
          key_version: values[3],
          provider: values[4],
          scope: values[5],
          secret_name: values[6],
          actor: values[7],
          status: values[8],
          error_code: values[9],
          created_at: new Date().toISOString(),
        });
        return [];
      }
      if (query.includes("FROM kms_audit_logs")) {
        return auditLogs.map((entry, idx) => ({ id: `audit-${idx}`, ...entry }));
      }
      if (query.includes("FROM kms_keys")) {
        return keys;
      }
      if (query.includes("FROM project_control_secrets")) {
        return controlSecrets;
      }
      if (query.includes("FROM project_secrets")) {
        return projectSecrets;
      }
      return [];
    },
    {
      begin: async (fn: (tx: SQL) => Promise<unknown>) => fn(db as unknown as SQL),
    },
  ) as unknown as SQL;

  return { db, auditLogs, keys, controlSecrets, projectSecrets };
}

describe("KMS envelope encryption primitive", () => {
  test("seals and unseals enc:v2 envelope with AAD context binding", async () => {
    const provider = new LocalKmsKeyProvider({
      activeKeyId: "supacloud-master-v1",
      activeKeyVersion: 1,
      activeMaterial: KEY_V1,
    });
    const context = { projectRef: "proj_alpha", scope: "wrapper", name: "stripe_main" };
    const { ciphertext, header } = await encryptEnvelope("sk_live_secret_123", provider, context);

    expect(isEnvelopeSecret(ciphertext)).toBe(true);
    expect(isEncryptedSecret(ciphertext)).toBe(true);
    expect(header.v).toBe(2);
    expect(header.kid).toBe("supacloud-master-v1");
    expect(header.ver).toBe(1);
    expect(ciphertext).not.toContain("sk_live_secret_123");

    const opened = await decryptEnvelope(ciphertext, provider, context);
    expect(opened.plaintext).toBe("sk_live_secret_123");

    await expect(
      decryptEnvelope(ciphertext, provider, { projectRef: "proj_other", scope: "wrapper", name: "stripe_main" }),
    ).rejects.toBeInstanceOf(KmsEnvelopeError);
  });

  test("rewraps DEK to a new KEK version without altering ciphertext payload", async () => {
    const v1Provider = new LocalKmsKeyProvider({
      activeKeyId: "supacloud-master",
      activeKeyVersion: 1,
      activeMaterial: KEY_V1,
    });
    const v2Provider = new LocalKmsKeyProvider({
      activeKeyId: "supacloud-master",
      activeKeyVersion: 2,
      activeMaterial: KEY_V2,
      historicalKeys: [{ keyId: "supacloud-master", keyVersion: 1, material: KEY_V1 }],
    });

    const context = { projectRef: "proj_a", scope: "notification", name: "smtp_pass" };
    const sealed = await encryptEnvelope("smtp-password-xyz", v1Provider, context);
    const before = parseEnvelopeSecret(sealed.ciphertext);

    const rotated = await rewrapEnvelope(sealed.ciphertext, v1Provider, v2Provider, context);
    const after = parseEnvelopeSecret(rotated.ciphertext);

    expect(after.header.ver).toBe(2);
    expect(after.header.edek).not.toBe(before.header.edek);
    expect(Buffer.compare(after.payload, before.payload)).toBe(0);

    const opened = await decryptEnvelope(rotated.ciphertext, v2Provider, context);
    expect(opened.plaintext).toBe("smtp-password-xyz");
  });

  test("supports external HTTP KMS plugin wrap and unwrap", async () => {
    const calls: string[] = [];
    const external = new HttpExternalKmsProvider({
      endpoint: "https://kms.internal.example",
      activeKeyId: "ext-key-1",
      activeKeyVersion: 7,
      token: "kms-bearer",
      fetchImpl: async (url, init) => {
        calls.push(url);
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        if (url.endsWith("/wrap")) {
          const dek = String(body.plaintext_dek);
          return new Response(JSON.stringify({ wrapped_dek: `wrapped:${dek}`, key_id: "ext-key-1", key_version: 7 }));
        }
        const wrapped = String(body.wrapped_dek);
        return new Response(JSON.stringify({ plaintext_dek: wrapped.replace("wrapped:", "") }));
      },
    });

    const sealed = await encryptEnvelope("oauth-client-secret", external, { projectRef: "p1", scope: "connector", name: "oauth" });
    expect(sealed.header.provider).toBe("external-http");
    expect(sealed.header.ver).toBe(7);

    const opened = await decryptEnvelope(sealed.ciphertext, external, { projectRef: "p1", scope: "connector", name: "oauth" });
    expect(opened.plaintext).toBe("oauth-client-secret");
    expect(calls).toEqual([
      "https://kms.internal.example/wrap",
      "https://kms.internal.example/unwrap",
    ]);
  });

  test("KmsService upgrades legacy enc:v1 secrets, records zero-plaintext audits", async () => {
    const { db, auditLogs } = createMockDb();
    const kms = new KmsService({ db, activeMaterial: KEY_V1 });

    const legacyV1 = encryptSecretWithKey("legacy-webhook-secret", KEY_V1);
    expect(await kms.decrypt(legacyV1, { projectRef: "proj_1", scope: "webhook", name: "wh1" })).toBe("legacy-webhook-secret");

    const rewrapped = await kms.rewrap(legacyV1, { projectRef: "proj_1", scope: "webhook", name: "wh1" });
    expect(rewrapped.upgradedFromLegacy).toBe(true);
    expect(isEnvelopeSecret(rewrapped.ciphertext)).toBe(true);
    expect(await kms.decrypt(rewrapped.ciphertext, { projectRef: "proj_1", scope: "webhook", name: "wh1" })).toBe("legacy-webhook-secret");

    expect(auditLogs.length).toBeGreaterThanOrEqual(3);
    const serializedAudit = JSON.stringify(auditLogs);
    expect(serializedAudit).not.toContain("legacy-webhook-secret");
    expect(serializedAudit).not.toContain("enc:v2:");
  });
});
