import { strictEqual, ok } from "node:assert";
import { mount, tick, unmount } from "svelte";
import Dashboard from "./+page.svelte";
import { page } from "./page.test-fixture.svelte";

const originalFetch = globalThis.fetch;
const a = "a".repeat(64), b = "b".repeat(64);
function runtime(ref: string, app: string, env: string) {
  return { project_ref: ref, application_id: app, environment_id: env, readiness: null };
}
function inventory(ref: string, app: string, id = a, next: string | null = null) {
  return { project_ref: ref, application_id: app, next_cursor: next, releases: [{
    schema: "supacloud.application-release.v1", project_ref: ref, application_id: app,
    release_id: id, manifest_sha256: "d".repeat(64), created_at: "2026-09-28T00:00:00.000Z",
    targets: [{ name: "api", kind: "http", object_id: "c".repeat(64), entrypoint: "bundle/index.js" }],
  }] };
}
function development(ref: string, app: string) {
  return {
    project_ref: ref, application_id: app, release_id: a, target: "api", object_id: "c".repeat(64),
    correlation: "verified-build-snapshot",
    context: {
      schema: "supacloud.application-development.v1", source: "current-graph", deploymentVerified: false,
      modules: [], routes: [], commands: [], jobs: [], resourceUses: [], executionPlans: [],
      resources: [{ name: "reviews-db", kind: "database" }],
      diagnostics: [
        { code: "SC8103", severity: "warn", file: "src/reviews.ts", line: 10 },
        { code: "SC8103", severity: "warn", file: "src/reviews.ts", line: 20 },
      ],
      omitted: { modules: 0, providers: 0, routes: 0, commands: 0, jobs: 0, resources: 0, resourceUses: 0, plans: 0, diagnostics: 0 },
      limits: { outputBytes: 65536, modules: 64, providers: 128, routes: 256, commands: 128, jobs: 128,
        resources: 64, resourceUses: 128, plans: 128, diagnostics: 64 },
    },
    release_evidence: {
      schema: "supacloud.release-evidence.v1",
      correlation: "verified-build-snapshot",
      deploymentVerified: false,
      target: "api",
      build: {
        producer: "supacloud-compiler",
        deploymentReady: false,
        manifestSha256: "d".repeat(64),
        objectId: "c".repeat(64),
        entryKind: "http",
        entrypoint: "bundle/index.js",
        files: 5,
        bytes: 1024,
      },
      contract: {
        status: "present",
        schema: "supacloud.application-development.v1",
        resources: 1,
        diagnostics: { errors: 0, warnings: 2 },
      },
      aot: {
        status: "present",
        zeroEvalVerified: true,
        hostTarget: "bun-native",
        aotProfile: "pure",
        pureAot: true,
        pureAotCompatible: true,
        hasAotTsEntrypoint: true,
        aotFallbackCount: 0,
        recommendedDeliveryTier: "native-aot",
      },
      governance: {
        status: "present",
        commands: 1,
        jobs: 0,
        requiredCapabilities: {
          authorize: true,
          idempotency: true,
          transaction: true,
          audit: true,
          rpc: [],
        },
      },
      migrations: {
        status: "present",
        count: 1,
        latestVersion: "2026122601",
        executionPerformed: false,
        compatibility: "not-proven",
        dataRecovery: "separate-required",
      },
      rollback: {
        application: "Activate the previous immutable release.",
        database: "Apply the reviewed migration repair path.",
        storage: "Restore the referenced object version.",
      },
      notes: ["Local artifact integrity only."],
    },
  };
}
function evidence(ref: string, app: string, env: string) {
  return {
    project_ref: ref, application_id: app, environment_id: env,
    evidence: {
      schema: "supacloud.deployment-evidence.v1", status: "unknown",
      recorded_at: "2026-10-04T00:00:00.000Z",
      scope: { project_ref: ref, application_id: app, environment_id: env },
      source: { commit_sha: null, manifest_sha256: "d".repeat(64), contract_schema: null, environment_binding_version: null },
      database: {
        provider: "postgresql", version: "unknown", topology: "single-node",
        migration: { status: "confirmed", inventory_sha256: "e".repeat(64), compatibility: "verified" },
        backup: { status: "unknown", latest_success_at: null, freshness_seconds: null },
        recovery: { status: "unknown", drill_id: null, rpo_seconds: null, rto_seconds: null },
      },
      components: [{ name: "edge-runtime", version: null, status: "confirmed", health_check: null, checked_at: "2026-10-04T00:00:00.000Z" }],
      activation: { release_id: a, configuration_id: "01234567-89ab-4def-8123-456789abcdef", activation_id: "01234567-89ab-4def-8123-456789abcdef" },
      health: { status: "confirmed", checked_at: "2026-10-04T00:00:00.000Z", authenticated_smoke: "unknown" },
      rollback: { release_id: null, configuration_id: null, status: "unknown", result: null },
      notes: ["fixture"],
    },
  };
}
function commandLedger(ref: string) {
  return {
    installed: true,
    project_ref: ref,
    summary: { total: 0, confirmed: 0, rejected: 0, pending: 0, unknown: 0 },
    items: [],
  };
}
function network(handler: (url: string, init: RequestInit) => Promise<Response>) {
  globalThis.fetch = Object.assign(async (url: RequestInfo | URL, init: RequestInit = {}) =>
    handler(String(url), init), originalFetch);
}
async function eventually(check: () => void) {
  let error: unknown;
  for (let i = 0; i < 300; i++) {
    try { check(); return; } catch (failure) { error = failure; }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw error;
}
const text = () => document.body.textContent ?? "";
function button(label: string) {
  const found = [...document.querySelectorAll("button")].find(node =>
    node.textContent?.trim() === label || node.getAttribute("aria-label") === label);
  ok(found, `Missing button ${label}`);
  return found;
}
function section(title: string) {
  const found = [...document.querySelectorAll("section")].find(node =>
    node.querySelector("h2")?.textContent === title);
  ok(found, `Missing section ${title}`);
  return found;
}
const target = document.body.appendChild(document.createElement("div"));
let component: ReturnType<typeof mount> | undefined;
try {
  const late = Promise.withResolvers<Response>();
  const signals: AbortSignal[] = [];
  const urls: string[] = [];
  network(async (url, init) => {
    urls.push(url);
    if (url.includes("/demo/")) { signals.push(init.signal!); return late.promise; }
    if (url.includes("/command-ledger")) return Response.json(commandLedger("other"));
    if (url.endsWith("/runtime")) return Response.json({ error: "private-error" }, { status: 503 });
    if (url.endsWith("/deployment-evidence")) return Response.json(evidence("other", "next-app", "prod"));
    return Response.json(inventory("other", "next-app", url.includes("cursor=") ? b : a,
      url.includes("cursor=") ? null : a));
  });
  component = mount(Dashboard, { target });
  await eventually(() => strictEqual(signals.length, 7));
  ok(document.querySelector('[data-svadmin-content-page="application-runtime"]'));
  strictEqual(document.querySelectorAll('[data-svadmin-data-state="loading"]').length, 6);
  page.params.ref = "other";
  page.url = new URL("http://localhost/project/other/applications?application=next-app&environment=prod");
  await eventually(() => ok(text().includes(a)));
  ok(signals.every(signal => signal.aborted));
  ok(text().includes("Data unavailable"));
  ok(!text().includes("private-error"));
  ok(section("Runtime").querySelector('[data-svadmin-data-state="error"] button'));
  ok(section("Stored releases").querySelector('table[data-slot="table"]'));
  late.resolve(Response.json(inventory("demo", "reviews", "f".repeat(64))));
  await tick();
  ok(!text().includes("f".repeat(64)));
  button("Next").click();
  await eventually(() => ok(text().includes(b)));
  ok(urls.some(url => url.endsWith(`cursor=${a}`)));
  strictEqual(button("Next").disabled, true);
  button("Previous").click();
  await eventually(() => ok(text().includes(a)));
  strictEqual(button("Previous").disabled, true);

  network(async url => url.includes("/command-ledger")
    ? Response.json(commandLedger("other"))
    : url.endsWith("/runtime")
    ? Response.json(runtime("other", "next-app", "prod"))
    : url.endsWith("/deployment-evidence") ? Response.json(evidence("other", "next-app", "prod"))
    : new Response("{"));
  section("Runtime").querySelector<HTMLButtonElement>('[data-svadmin-data-state="error"] button')!.click();
  await eventually(() => ok(text().includes("No active activation record")));
  await eventually(() => ok(text().includes("Data unavailable")));
  ok(!text().includes(a));
  ok(!text().includes("No stored releases"));

  network(async url => {
    urls.push(url);
    if (url.includes("/command-ledger")) return Response.json(commandLedger("other"));
    if (url.endsWith("/runtime")) return Response.json(runtime("other", "next-app", "prod"));
    if (url.includes("/development")) return Response.json(development("other", "next-app"));
    if (url.endsWith("/deployment-evidence")) return Response.json(evidence("other", "next-app", "prod"));
    return Response.json(inventory("other", "next-app", a));
  });
  button("Refresh").click();
  await eventually(() => ok(text().includes(a)));
  button("api").click();
  await eventually(() => ok(text().includes("Verified build snapshot")));
  strictEqual(text().match(/SC8103/g)?.length, 2);
  ok(text().includes("src/reviews.ts:10") && text().includes("src/reviews.ts:20"));
  ok(text().includes("Build release evidence"));
  ok(text().includes("Active deployment correlation"));
  ok(text().includes("Matches active environment release"));
  ok(text().includes("native-aot"));
  ok(text().includes("2026122601"));
  ok(text().includes("Required checks & next actions"));
  ok(section("Application development").querySelector('table[data-slot="table"]'));
  ok(urls.some(url => url.includes(`/releases/${a}/development?target=api`)));

  network(async () => Response.json({ ...development("other", "next-app"), object_id: "d".repeat(64) }));
  button("api").click();
  await eventually(() => ok(section("Application development").querySelector('[data-svadmin-data-state="error"]')));
  ok(!text().includes("Verified build snapshot"));

  const pendingDevelopment = Promise.withResolvers<Response>();
  const developmentSignals: AbortSignal[] = [];
  network(async (url, init) => {
    if (url.includes("/development")) { developmentSignals.push(init.signal!); return pendingDevelopment.promise; }
    if (url.includes("/command-ledger")) return Response.json(commandLedger("third"));
    if (url.endsWith("/runtime")) return Response.json(runtime("third", "third-app", "prod"));
    if (url.endsWith("/deployment-evidence")) return Response.json(evidence("third", "third-app", "prod"));
    return Response.json(inventory("third", "third-app", b));
  });
  section("Application development").querySelector<HTMLButtonElement>('[data-svadmin-data-state="error"] button')!.click();
  await eventually(() => strictEqual(developmentSignals.length, 1));
  page.params.ref = "third";
  page.url = new URL("http://localhost/project/third/applications?application=third-app&environment=prod");
  await eventually(() => ok(text().includes(b)));
  ok(developmentSignals[0]?.aborted);
  pendingDevelopment.resolve(Response.json(development("other", "next-app")));
  await tick();
  ok(!text().includes("SC8103"));
  ok(!text().includes("Verified build snapshot"));

  page.url = new URL("http://localhost/project/third/applications");
  await eventually(() => ok(text().includes("Application and environment IDs are required.")));
  const applicationInput = document.querySelector<HTMLInputElement>('input[name="application"]');
  const environmentInput = document.querySelector<HTMLInputElement>('input[name="environment"]');
  ok(applicationInput && environmentInput);
  strictEqual(applicationInput.getAttribute("data-slot"), "input");
  strictEqual(environmentInput.getAttribute("data-slot"), "input");
  strictEqual(button("Refresh").disabled, true);
  applicationInput.value = "invalid app";
  applicationInput.dispatchEvent(new Event("input", { bubbles: true }));
  environmentInput.value = "prod";
  environmentInput.dispatchEvent(new Event("input", { bubbles: true }));
  await tick();
  button("Open").click();
  await tick();
  strictEqual(page.url.search, "");

  let emptyReads = 0;
  network(async url => {
    emptyReads += 1;
    if (url.includes("/command-ledger")) return Response.json(commandLedger("third"));
    if (url.endsWith("/runtime")) return Response.json(runtime("third", "selected-app", "prod"));
    if (url.endsWith("/deployment-evidence")) return Response.json({
      project_ref: "third", application_id: "selected-app", environment_id: "prod", evidence: null,
    });
    if (url.includes("/releases?")) return Response.json({
      project_ref: "third", application_id: "selected-app", next_cursor: null, releases: [],
    });
    return Response.json({ previews: [] });
  });
  applicationInput.value = "selected-app";
  applicationInput.dispatchEvent(new Event("input", { bubbles: true }));
  await tick();
  button("Open").click();
  await eventually(() => ok(text().includes("No stored releases")));
  strictEqual(page.url.searchParams.get("application"), "selected-app");
  strictEqual(page.url.searchParams.get("environment"), "prod");
  strictEqual(emptyReads, 7);
  ok(section("Stored releases").querySelector('[data-svadmin-data-state="empty"]'));
  ok(section("Application previews").querySelector('[data-svadmin-data-state="empty"]'));
  strictEqual(button("Create preview").disabled, true);

  const pendingPreview = Promise.withResolvers<Response>();
  const writes: RequestInit[] = [];
  network(async (url, init) => {
    if (init.method === "POST") { writes.push(init); return pendingPreview.promise; }
    if (url.includes("/command-ledger")) return Response.json(commandLedger("third"));
    if (url.endsWith("/runtime")) return Response.json(runtime("third", "selected-app", "prod"));
    if (url.endsWith("/deployment-evidence")) return Response.json(evidence("third", "selected-app", "prod"));
    if (url.includes("/releases?")) return Response.json(inventory("third", "selected-app"));
    return Response.json({ previews: [] });
  });
  button("Refresh").click();
  await eventually(() => strictEqual(button("Create preview").disabled, false));
  button("Create preview").click();
  button("Create preview").click();
  await eventually(() => strictEqual(writes.length, 1));
  strictEqual(writes[0]?.body, JSON.stringify({ release_id: a, data_mode: "schema_only" }));
  pendingPreview.resolve(Response.json({ error: "private-preview-error" }, { status: 503 }));
  await eventually(() => ok(section("Application previews").querySelector('[data-svadmin-data-state="error"]')));
  ok(!text().includes("private-preview-error"));
  section("Application previews").querySelector<HTMLButtonElement>('[data-svadmin-data-state="error"] button')!.click();
  await eventually(() => ok(section("Application previews").querySelector('[data-svadmin-data-state="empty"]')));
  strictEqual(writes.length, 1);

  const hanging = Promise.withResolvers<Response>();
  const unmountSignals: AbortSignal[] = [];
  network(async (_url, init) => { unmountSignals.push(init.signal!); return hanging.promise; });
  button("Refresh").click();
  await eventually(() => strictEqual(unmountSignals.length, 6));
  await unmount(component);
  component = undefined;
  ok(unmountSignals.every(signal => signal.aborted));
  hanging.resolve(Response.json({}));
} finally {
  if (component) await unmount(component);
  target.remove();
  globalThis.fetch = originalFetch;
}
