import { createHmac } from "node:crypto";
import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import type { Project } from "../../src/db";
import { createProjectInboundEmailRoutes } from "../../src/routes/project-inbound-email";
import { createProjectModerationRoutes } from "../../src/routes/project-moderation";
import {
  ContentModerationService,
  evaluateLocalModeration,
} from "../../src/services/content-moderation.service";
import {
  InboundEmailService,
  matchesRecipientPattern,
  parseRawMimeEmail,
} from "../../src/services/inbound-email.service";
import {
  PlatformCircuitBreaker,
  PlatformGovernanceService,
} from "../../src/services/platform-governance.service";
import { createPlatformCapability } from "../../src/utils/platform-capability";

function makeProject(ref = "proj-mail"): Project {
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
    config: {},
    created_at: new Date("2026-01-01T00:00:00Z"),
    updated_at: new Date("2026-01-01T00:00:00Z"),
  };
}

describe("Inbound Email Parsing Gateway & Content Moderation Pipeline", () => {
  test("parseRawMimeEmail extracts headers, SPF/DKIM/DMARC auth results, text/html parts, and attachments", () => {
    const subjectEncoded = Buffer.from("Test Invoice \u201cOK\u201d", "utf8").toString("base64");
    const attachmentContent = Buffer.from("Hello PDF Attachment!", "utf8").toString("base64");
    const rawMime = [
      "From: Alice <alice@sender.example>",
      "To: Support <support@acme.example>, Billing <billing@acme.example>",
      `Subject: =?UTF-8?B?${subjectEncoded}?=`,
      "Message-ID: <msg-42@sender.example>",
      "Authentication-Results: mx.acme.example; spf=pass smtp.mailfrom=sender.example; dkim=pass; dmarc=pass",
      'Content-Type: multipart/mixed; boundary="outer-bound"',
      "",
      "--outer-bound",
      'Content-Type: multipart/alternative; boundary="inner-bound"',
      "",
      "--inner-bound",
      'Content-Type: text/plain; charset="utf-8"',
      "Content-Transfer-Encoding: quoted-printable",
      "",
      "Line 1=0ALine 2=20end",
      "--inner-bound",
      'Content-Type: text/html; charset="utf-8"',
      "",
      "<p>Hello HTML</p>",
      "--inner-bound--",
      "--outer-bound",
      'Content-Type: application/pdf; name="invoice.pdf"',
      "Content-Transfer-Encoding: base64",
      'Content-Disposition: attachment; filename="invoice.pdf"',
      "",
      attachmentContent,
      "--outer-bound--",
    ].join("\r\n");

    const parsed = parseRawMimeEmail(rawMime);
    expect(parsed.from_address).toBe("alice@sender.example");
    expect(parsed.to_addresses).toEqual(["support@acme.example", "billing@acme.example"]);
    expect(parsed.subject).toBe("Test Invoice \u201cOK\u201d");
    expect(parsed.message_id).toBe("<msg-42@sender.example>");
    expect(parsed.auth_results).toEqual({
      spf: "pass",
      dkim: "pass",
      dmarc: "pass",
      raw: "mx.acme.example; spf=pass smtp.mailfrom=sender.example; dkim=pass; dmarc=pass",
    });
    expect(parsed.text_body).toBe("Line 1\nLine 2 end");
    expect(parsed.html_body).toBe("<p>Hello HTML</p>");
    expect(parsed.attachments).toHaveLength(1);
    expect(parsed.attachments[0]?.filename).toBe("invoice.pdf");
    expect(Buffer.from(parsed.attachments[0]!.content_bytes).toString("utf8")).toBe("Hello PDF Attachment!");

    expect(matchesRecipientPattern("*@acme.example", parsed.to_addresses)).toBe(true);
    expect(matchesRecipientPattern("*@other.example", parsed.to_addresses)).toBe(false);
  });

  test("InboundEmailService verifies HMAC, enforces DMARC, uploads clean attachments, quarantines ELF malware, dispatches & replays", async () => {
    const routes = new Map<string, Record<string, unknown>>();
    const emails = new Map<string, Record<string, unknown>>();
    const secrets = new Map<string, string>();
    const storageUploads: Array<{ bucket: string; path: string; size: number }> = [];
    let invokeCount = 0;
    let shouldFailInvoke = false;

    const mockDb = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.startsWith("INSERT INTO project_inbound_email_routes")) {
          const [
            id, ref, routeName, pattern, targetFn, bucket, scanAtt, reqDmarc,
            allowed, blocked, secretName, enabled,
          ] = values;
          const row = {
            id: String(id),
            project_ref: String(ref),
            route_name: String(routeName),
            recipient_pattern: String(pattern),
            target_function: targetFn ? String(targetFn) : null,
            storage_bucket: String(bucket),
            scan_attachments: Boolean(scanAtt),
            require_dmarc_pass: Boolean(reqDmarc),
            allowed_senders: JSON.parse(String(allowed)),
            blocked_senders: JSON.parse(String(blocked)),
            signing_secret_name: secretName ? String(secretName) : null,
            enabled: Boolean(enabled),
            created_at: "2026-06-01T00:00:00Z",
            updated_at: "2026-06-01T00:00:00Z",
          };
          routes.set(`${String(ref)}:${String(routeName)}`, row);
          return [row];
        }
        if (q.startsWith("SELECT * FROM project_inbound_email_routes WHERE project_ref =")) {
          const ref = String(values[0]);
          return [...routes.values()].filter((r) => r["project_ref"] === ref);
        }
        if (q.startsWith("INSERT INTO project_inbound_emails")) {
          const [
            id, ref, routeId, routeName, msgId, fromAddr, toAddrs, subject,
            authRes, textBody, htmlBody, attachments, headers, status, targetFn, errMsg,
          ] = values;
          const row: Record<string, unknown> = {
            id: String(id),
            project_ref: String(ref),
            route_id: routeId,
            route_name: routeName,
            message_id: msgId,
            from_address: String(fromAddr),
            to_addresses: JSON.parse(String(toAddrs)),
            subject: String(subject),
            auth_results: JSON.parse(String(authRes)),
            text_body: textBody,
            html_body: htmlBody,
            attachments: JSON.parse(String(attachments)),
            headers: JSON.parse(String(headers)),
            status: String(status),
            target_function: targetFn,
            response_status: null,
            error_message: errMsg,
            received_at: "2026-06-01T00:00:00Z",
            dispatched_at: null,
            updated_at: "2026-06-01T00:00:00Z",
          };
          emails.set(String(id), row);
          return [row];
        }
        if (q.startsWith("UPDATE project_inbound_emails SET status = 'dispatched'")) {
          const [respStatus, ref, id] = values;
          const row = emails.get(String(id));
          if (row && row["project_ref"] === String(ref)) {
            row["status"] = "dispatched";
            row["response_status"] = Number(respStatus);
            row["error_message"] = null;
          }
          return row ? [row] : [];
        }
        if (q.startsWith("UPDATE project_inbound_emails SET status = 'failed'")) {
          const [respStatus, errMsg, ref, id] = values;
          const row = emails.get(String(id));
          if (row && row["project_ref"] === String(ref)) {
            row["status"] = "failed";
            row["response_status"] = Number(respStatus);
            row["error_message"] = String(errMsg);
          }
          return row ? [row] : [];
        }
        if (q.startsWith("UPDATE project_inbound_emails SET status = 'queued'")) {
          const [ref, id] = values;
          const row = emails.get(String(id));
          if (row && row["project_ref"] === String(ref)) {
            row["status"] = "queued";
            row["error_message"] = null;
          }
          return row ? [row] : [];
        }
        if (q.startsWith("SELECT * FROM project_inbound_emails WHERE project_ref = ? AND id =")) {
          const [ref, id] = values;
          const row = emails.get(String(id));
          return row && row["project_ref"] === String(ref) ? [row] : [];
        }
        if (q.includes("FROM project_inbound_emails WHERE project_ref = ? AND status IN ('failed'")) {
          const ref = String(values[0]);
          return [...emails.values()].filter(
            (r) => r["project_ref"] === ref && (r["status"] === "failed" || r["status"] === "quarantined"),
          );
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    const svc = new InboundEmailService({
      db: mockDb,
      findProject: async (ref) => makeProject(ref),
      writeSecret: async (ref, _s, name, val) => {
        secrets.set(`${ref}:${name}`, val);
      },
      readSecret: async (ref, _s, name) => secrets.get(`${ref}:${name}`) ?? null,
      uploadStorage: async (_ref, bucket, path, data) => {
        storageUploads.push({ bucket, path, size: data.byteLength });
        return true;
      },
      invokeFunction: async () => {
        invokeCount += 1;
        if (shouldFailInvoke) return { ok: false, status: 500, error: "downstream 500" };
        return { ok: true, status: 202 };
      },
    });

    await svc.upsertRoute("proj-mail", {
      route_name: "support-intake",
      recipient_pattern: "*@acme.example",
      target_function: "handle-ticket",
      storage_bucket: "mail-assets",
      scan_attachments: true,
      require_dmarc_pass: true,
      blocked_senders: ["spammer@bad.example"],
      signing_secret: "email-hmac-secret",
    });

    const cleanRaw = [
      "From: user@trusted.example",
      "To: help@acme.example",
      "Subject: Question",
      "Authentication-Results: mx; dmarc=pass",
      'Content-Type: text/plain; charset="utf-8"',
      "",
      "Need help with order #1.",
    ].join("\r\n");
    const sig = createHmac("sha256", "email-hmac-secret").update(cleanRaw).digest("hex");

    // 1) Invalid signature rejected
    await expect(
      svc.ingestEmail("proj-mail", { raw_mime: cleanRaw, signature: "bad" }),
    ).rejects.toThrow("Invalid inbound email HMAC signature");

    // 2) Valid signature succeeds and dispatches
    const okEmail = await svc.ingestEmail("proj-mail", { raw_mime: cleanRaw, signature: `sha256=${sig}` });
    expect(okEmail.status).toBe("dispatched");
    expect(okEmail.response_status).toBe(202);
    expect(invokeCount).toBe(1);

    // 3) Malicious ELF executable attachment quarantined instead of dispatched
    const elfBytes = Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01, 0x01, 0x00]).toString("base64");
    const elfBody = JSON.stringify({
      from: "attacker@trusted.example",
      to: ["help@acme.example"],
      subject: "Payload",
    });
    const elfSig = createHmac("sha256", "email-hmac-secret").update(elfBody).digest("hex");
    const quarantined = await svc.ingestEmail("proj-mail", {
      from: "attacker@trusted.example",
      to: ["help@acme.example"],
      subject: "Payload",
      headers: { "authentication-results": "mx; dmarc=pass" },
      attachments: [{ filename: "evil.txt", content_type: "text/plain", content_base64: elfBytes }],
      signature: elfSig,
    });
    expect(quarantined.status).toBe("quarantined");
    expect(quarantined.attachments[0]?.quarantined).toBe(true);
    expect(quarantined.attachments[0]?.storage_path).toContain("_quarantine/");
    expect(storageUploads[0]?.bucket).toBe("mail-assets");

    // 4) Failed downstream invoke can be listed and replayed via PlatformGovernanceService
    shouldFailInvoke = true;
    const failedEmail = await svc.ingestEmail("proj-mail", { raw_mime: cleanRaw, signature: sig });
    expect(failedEmail.status).toBe("failed");

    const gov = new PlatformGovernanceService({
      db: mockDb,
      findProject: async (ref) => makeProject(ref),
      circuitBreaker: new PlatformCircuitBreaker(),
      replayInboundEmail: async (ref, id) => await svc.replayEmail(ref, id),
    });
    const failedList = await gov.listFailedJobs("proj-mail", 20);
    expect(failedList.some((j) => j.subsystem === "inbound_email" && j.job_id === failedEmail.id)).toBe(true);

    shouldFailInvoke = false;
    const replayed = await gov.replayFailedJob("proj-mail", {
      subsystem: "inbound_email",
      job_id: failedEmail.id,
    });
    expect(replayed.status).toBe("queued");
    expect((await svc.getEmail("proj-mail", failedEmail.id)).status).toBe("dispatched");
  });

  test("ContentModerationService evaluates local rules, PII leaks, webhook scores, quarantines Storage objects, and resolves review queue", async () => {
    const policies = new Map<string, Record<string, unknown>>();
    const events = new Map<string, Record<string, unknown>>();
    const queue = new Map<string, Record<string, unknown>>();
    const uploads = new Map<string, Uint8Array>();
    const deleted: string[] = [];

    const mockDb = Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const q = strings.join("?").replace(/\s+/g, " ").trim();
        if (q.startsWith("SELECT * FROM project_moderation_policies WHERE project_ref =")) {
          const row = policies.get(String(values[0]));
          return row ? [row] : [];
        }
        if (q.startsWith("INSERT INTO project_moderation_policies")) {
          const [
            ref, enabled, provider, url, secretName, defAction, flagT, blockT,
            blockPii, maxUrls, keywords, regexes, qBucket,
          ] = values;
          const row = {
            project_ref: String(ref),
            enabled: Boolean(enabled),
            provider: String(provider),
            provider_url: url,
            provider_secret_name: secretName,
            default_action: String(defAction),
            flag_threshold: Number(flagT),
            block_threshold: Number(blockT),
            block_pii: Boolean(blockPii),
            max_urls: Number(maxUrls),
            blocked_keywords: JSON.parse(String(keywords)),
            blocked_regexes: JSON.parse(String(regexes)),
            quarantine_bucket: String(qBucket),
            updated_at: "2026-06-01T00:00:00Z",
          };
          policies.set(String(ref), row);
          return [row];
        }
        if (q.startsWith("INSERT INTO project_moderation_events")) {
          const [
            id, ref, contentType, subjectId, sourceRef, preview, decision,
            providerUsed, scores, flagged, reasons, qPath,
          ] = values;
          const row = {
            id: String(id),
            project_ref: String(ref),
            content_type: String(contentType),
            subject_id: subjectId,
            source_ref: sourceRef,
            content_preview: preview,
            decision: String(decision),
            provider_used: String(providerUsed),
            category_scores: JSON.parse(String(scores)),
            flagged_categories: JSON.parse(String(flagged)),
            reasons: JSON.parse(String(reasons)),
            quarantined_storage_path: qPath ?? null,
            created_at: "2026-06-01T00:00:00Z",
          };
          events.set(String(id), row);
          return [row];
        }
        if (q.startsWith("INSERT INTO project_moderation_review_queue")) {
          const [id, ref, eventId, decisionBefore, preview, sourceRef, flagged] = values;
          const row = {
            id: String(id),
            project_ref: String(ref),
            event_id: String(eventId),
            status: "pending",
            decision_before: String(decisionBefore),
            content_preview: preview,
            source_ref: sourceRef,
            flagged_categories: JSON.parse(String(flagged)),
            reviewer_notes: null,
            resolved_by: null,
            created_at: "2026-06-01T00:00:00Z",
            resolved_at: null,
          };
          queue.set(String(id), row);
          return [row];
        }
        if (q.startsWith("UPDATE project_moderation_review_queue SET status =")) {
          const [statusVal, notes, resolvedBy, ref, id] = values;
          const row = queue.get(String(id));
          if (row && row["project_ref"] === String(ref)) {
            row["status"] = String(statusVal);
            row["reviewer_notes"] = notes;
            row["resolved_by"] = resolvedBy;
            row["resolved_at"] = "2026-06-01T00:01:00Z";
            return [row];
          }
          return [];
        }
        return [];
      },
      { unsafe: async () => [] },
    ) as unknown as SQL;

    // Pure local rule evaluation sanity check
    const localPii = evaluateLocalModeration({
      text: "Contact me at test@example.com or http://a.com http://b.com http://c.com",
      rules: {
        blocked_keywords: [],
        blocked_regexes: [],
        block_pii: true,
        max_urls: 2,
        flag_threshold: 0.5,
        block_threshold: 0.85,
      },
    });
    expect(localPii.decision).toBe("block");
    expect(localPii.flagged_categories).toContain("pii_leak");
    expect(localPii.flagged_categories).toContain("spam_links");

    const svc = new ContentModerationService({
      db: mockDb,
      findProject: async (ref) => makeProject(ref),
      writeSecret: async () => undefined,
      readSecret: async () => "hook-secret",
      fetchImpl: async () =>
        Response.json({
          decision: "flag",
          category_scores: { toxicity: 0.65 },
          flagged_categories: ["toxicity"],
          reasons: ["Mildly toxic phrasing"],
        }),
      downloadStorage: async () => new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 1, 2]),
      uploadStorage: async (_ref, bucket, path, bytes) => {
        uploads.set(`${bucket}/${path}`, bytes);
        return true;
      },
      deleteStorage: async (_ref, bucket, path) => {
        deleted.push(`${bucket}/${path}`);
        return true;
      },
    });

    await svc.updatePolicy("proj-mod", {
      provider: "webhook",
      provider_url: "https://mod.example.com/score",
      provider_secret: "sk-mod",
      blocked_keywords: ["forbidden-token"],
      quarantine_bucket: "quarantine-bin",
    });

    const flaggedRes = await svc.moderateContent("proj-mod", {
      text: "You are silly",
      subject_id: "user-1",
    });
    expect(flaggedRes.decision).toBe("flag");
    expect(flaggedRes.review_item_id).toBeTruthy();

    const resolved = await svc.resolveReviewItem("proj-mod", flaggedRes.review_item_id!, {
      resolution: "approve",
      notes: "False positive",
      resolved_by: "admin-1",
    });
    expect(resolved.status).toBe("approved");
    expect(resolved.resolved_by).toBe("admin-1");

    const objRes = await svc.moderateContent("proj-mod", {
      storage_object: { bucket: "avatars", path: "u1/avatar.png" },
      auto_quarantine: true,
    });
    expect(objRes.decision).toBe("quarantine");
    expect(objRes.quarantined_storage_path).toContain("quarantine-bin/");
    expect(deleted).toEqual(["avatars/u1/avatar.png"]);
    expect(uploads.size).toBe(1);
  });

  test("InboundEmail & Moderation routes enforce capability scopes and governance guards", async () => {
    const capSecret = "test-capability-secret-value";
    const emailRoutes = createProjectInboundEmailRoutes({
      capabilitySecret: capSecret,
      requireProject: async () => undefined,
      governance: {
        guardExecution: async () => {
          throw new Error("Paused by governance");
        },
      } as unknown as PlatformGovernanceService,
      service: {
        listRoutes: async () => [],
        upsertRoute: async () => ({} as never),
        deleteRoute: async () => ({ deleted: true, route_name: "r" }),
        ingestEmail: async () => ({} as never),
        listEmails: async () => [],
        getEmail: async () => ({} as never),
        replayEmail: async () => ({} as never),
      },
    });

    const modRoutes = createProjectModerationRoutes({
      capabilitySecret: capSecret,
      requireProject: async () => undefined,
      governance: {
        guardExecution: async (_ref, _cap, fn) => await fn(),
      },
      service: {
        getPolicy: async (ref) => ({
          project_ref: ref,
          enabled: true,
          provider: "local",
          provider_url: null,
          provider_secret_name: null,
          default_action: "flag",
          flag_threshold: 0.5,
          block_threshold: 0.85,
          block_pii: false,
          max_urls: 5,
          blocked_keywords: [],
          blocked_regexes: [],
          quarantine_bucket: "moderation-quarantine",
          updated_at: "2026-01-01T00:00:00Z",
        }),
        updatePolicy: async () => ({} as never),
        moderateContent: async () => ({
          id: "ev-1",
          project_ref: "proj-r",
          content_type: "text",
          subject_id: null,
          source_ref: null,
          content_preview: "hi",
          decision: "allow",
          provider_used: "local",
          category_scores: {},
          flagged_categories: [],
          reasons: [],
          quarantined_storage_path: null,
          review_item_id: null,
          created_at: "2026-01-01T00:00:00Z",
        }),
        listEvents: async () => [],
        listReviewQueue: async () => [],
        resolveReviewItem: async () => ({} as never),
      },
    });

    const badScopeToken = createPlatformCapability(capSecret, {
      projectRef: "proj-r",
      subject: "fn-1",
      scopes: ["ai"],
      ttlMs: 60_000,
    });
    const wrongCapRes = await emailRoutes.handle(
      new Request("http://localhost/v1/projects/proj-r/inbound-email/routes", {
        headers: { "x-supacloud-capability": badScopeToken },
      }),
    );
    expect(wrongCapRes.status).toBe(401);

    const modToken = createPlatformCapability(capSecret, {
      projectRef: "proj-r",
      subject: "fn-1",
      scopes: ["moderation"],
      ttlMs: 60_000,
    });
    const modCheckRes = await modRoutes.handle(
      new Request("http://localhost/v1/projects/proj-r/moderation/check", {
        method: "POST",
        headers: {
          "x-supacloud-capability": modToken,
          "content-type": "application/json",
        },
        body: JSON.stringify({ text: "hello clean world" }),
      }),
    );
    expect(modCheckRes.status).toBe(200);
    const modBody = (await modCheckRes.json()) as Record<string, unknown>;
    expect(modBody["decision"]).toBe("allow");
  });
});
