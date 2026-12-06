import { ok, strictEqual } from "node:assert";
import { mount, tick, unmount } from "svelte";
import AuditPage from "./+page.svelte";
import { page } from "./page.test-fixture.svelte";

const originalFetch = globalThis.fetch;

type RequestLog = { url: string; method: string; body?: string };

async function flush() {
  await new Promise((r) => setTimeout(r, 15));
  await tick();
  await new Promise((r) => setTimeout(r, 15));
  await tick();
}

const initialAuditLog = {
  id: "log-1",
  project_ref: "demo-app",
  event_type: "secrets.update",
  actor_id: "user-1",
  actor_type: "user",
  resource_type: "secret",
  resource_id: "EXISTING_KEY",
  details: { count: 1 },
  method: "POST",
  path: "/v1/projects/demo-app/secrets",
  status: 200,
  source: "management-api",
  request_id: "req-1",
  previous_hash: "0000",
  event_hash: "aaaa1111bbbb2222",
  chain_sequence: 1,
  created_at: "2026-12-06T00:00:00Z",
};

const calls: RequestLog[] = [];
let secretsStore = [{ name: "EXISTING_KEY", value: "********" }];
let forceAudit403 = false;

globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const url = String(input);
  const method = (init.method ?? "GET").toUpperCase();
  const bodyText = typeof init.body === "string" ? init.body : undefined;
  calls.push({ url, method, ...(bodyText ? { body: bodyText } : {}) });

  if (url.includes("/audit/integrity")) {
    return Response.json({
      status: "verified",
      consistent: true,
      reason: null,
      total_event_count: 1,
      verified_event_count: 1,
      checkpoint: {
        project_ref: "demo-app",
        last_event_id: "log-1",
        last_event_hash: "aaaa1111bbbb2222",
        event_count: 1,
        updated_at: "2026-12-06T00:00:00Z",
      },
    });
  }
  if (url.includes("/audit/exports") && method === "POST") {
    return Response.json({
      id: "exp-1",
      project_ref: "demo-app",
      format: "jsonl",
      status: "completed",
      row_count: 1,
      checksum: "deadbeef",
      created_at: "2026-12-06T00:00:00Z",
    });
  }
  if (url.includes("/audit/exports")) {
    return Response.json({ items: [] });
  }
  if (url.includes("/audit?")) {
    if (forceAudit403) {
      return new Response(JSON.stringify({ message: "Forbidden" }), { status: 403 });
    }
    return Response.json({ items: [initialAuditLog], total: 1, next_cursor: null });
  }
  if (url.endsWith("/secrets") && method === "GET") {
    return Response.json(secretsStore);
  }
  if (url.endsWith("/secrets") && method === "POST") {
    const submitted = JSON.parse(bodyText ?? "[]") as Array<{ name: string; value: string }>;
    for (const item of submitted) {
      secretsStore = [...secretsStore.filter((s) => s.name !== item.name), { name: item.name, value: "********" }];
    }
    return Response.json({ updated: submitted.length });
  }
  if (url.includes("/secrets/") && method === "DELETE") {
    const target = decodeURIComponent(url.split("/secrets/").pop() ?? "");
    secretsStore = secretsStore.filter((s) => s.name !== target);
    return Response.json({ deleted: true });
  }
  return Response.json({});
}, originalFetch);

const host = document.createElement("div");
document.body.appendChild(host);
const app = mount(AuditPage, { target: host });

try {
  await flush();
  ok(host.textContent?.includes("secrets.update"), "initial audit log should render");
  ok(host.textContent?.includes("verified"), "integrity status should render");

  // 1. Apply audit filter form submit
  const eventInput = host.querySelector('input[placeholder="secrets.update"]') as HTMLInputElement;
  ok(eventInput, "event type input exists");
  eventInput.value = "auth.login";
  eventInput.dispatchEvent(new window.Event("input", { bubbles: true }));
  await tick();
  const filterForm = eventInput.closest("form")!;
  filterForm.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await flush();
  ok(calls.some((c) => c.url.includes("event_type=auth.login")), "audit filter should query API with event_type");

  // 2. Trigger audit export POST
  const exportBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Export Audit Log"));
  ok(exportBtn, "export button exists");
  exportBtn.click();
  await flush();
  ok(calls.some((c) => c.url.endsWith("/audit/exports") && c.method === "POST"), "export should POST to /audit/exports");

  // 3. Switch to Vault tab
  const vaultTabBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Secrets Vault"));
  ok(vaultTabBtn, "vault tab button exists");
  vaultTabBtn.click();
  await flush();
  ok(host.textContent?.includes("EXISTING_KEY"), "existing secret should render in Vault tab");

  // 4. Upsert a new secret via form submit
  const nameInput = host.querySelector('input[placeholder="STRIPE_WEBHOOK_SECRET"]') as HTMLInputElement;
  const valInput = host.querySelector('input[type="password"]') as HTMLInputElement;
  nameInput.value = "NEW_API_TOKEN";
  nameInput.dispatchEvent(new window.Event("input", { bubbles: true }));
  valInput.value = "secret-value-123";
  valInput.dispatchEvent(new window.Event("input", { bubbles: true }));
  await tick();
  const secretForm = nameInput.closest("form")!;
  secretForm.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true }));
  await flush();
  const postSecretCall = calls.find((c) => c.url.endsWith("/secrets") && c.method === "POST");
  ok(postSecretCall, "secret upsert should POST /secrets");
  strictEqual(postSecretCall.body, JSON.stringify([{ name: "NEW_API_TOKEN", value: "secret-value-123" }]));
  ok(host.textContent?.includes("NEW_API_TOKEN"), "newly saved secret should appear in list");
  strictEqual(nameInput.value, "", "secret name input clears after save");

  // 5. Delete EXISTING_KEY via button click
  const existingRow = [...host.querySelectorAll("tr")].find((tr) => tr.textContent?.includes("EXISTING_KEY"));
  ok(existingRow, "existing secret row found");
  const deleteBtn = existingRow.querySelector("button")!;
  deleteBtn.click();
  await flush();
  ok(calls.some((c) => c.url.endsWith("/secrets/EXISTING_KEY") && c.method === "DELETE"), "delete should issue DELETE /secrets/EXISTING_KEY");
  ok(!host.textContent?.includes("EXISTING_KEY"), "deleted secret should disappear from DOM");

  // 6. Verify 403 permission handling on Audit tab reload
  forceAudit403 = true;
  const auditTabBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Audit Trail & Integrity"));
  auditTabBtn?.click();
  await tick();
  page.params.ref = "demo-app";
  const refreshBtn = [...host.querySelectorAll("button")].find((b) => b.textContent?.includes("Refresh"));
  refreshBtn?.click();
  await flush();
  const alertEl = host.querySelector('[role="alert"]');
  ok(alertEl, "403 should display alert notice");
} finally {
  await unmount(app);
  host.remove();
  globalThis.fetch = originalFetch;
}
