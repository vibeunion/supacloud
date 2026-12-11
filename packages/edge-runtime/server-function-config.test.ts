import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { releaseAuthority, PROJECT_RELEASE_FILE, type ProjectRelease } from "../management-api/src/services/project-release-contract";
import { replaceEdgeFunctionActivationManifest } from "../management-api/src/services/edge-function-activation-manifest";

setDefaultTimeout(30_000);

const PROJECT_REF = "configcontract";
const INTERNAL_TOKEN = "edge-runtime-config-test-token";
const SERVICE_ROLE_KEY = "edge-runtime-config-test-service-role";
const STAT_RACE_FAILURES = [
  ["stat_race_enoent", "ENOENT"],
  ["stat_race_enotdir", "ENOTDIR"],
] as const;

let fixtureRoot = "";
let projectRoot = "";
let edgeBaseUrl = "";
let activationGenerationReadLog = "";
let managementServer: Bun.Server<undefined> | undefined;
let edgeProcess: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
let edgeStdout: Promise<string> | undefined;
let edgeStderr: Promise<string> | undefined;

function functionSource(body: string): string {
  return `export default () => new Response(${JSON.stringify(body)});\n`;
}

async function writeLegacyFunction(slug: string, body: string): Promise<void> {
  await writeFile(join(projectRoot, `${slug}.ts`), functionSource(body));
}

async function writeVersionedFunction(
  slug: string,
  version: string,
  body: string,
): Promise<void> {
  const versionRoot = join(projectRoot, ".versions", slug, version);
  await mkdir(versionRoot, { recursive: true });
  await writeFile(join(versionRoot, "index.js"), functionSource(body));
}

async function writeFunctionConfig(slug: string, raw: string): Promise<void> {
  await writeFile(join(projectRoot, `${slug}.config.json`), raw);
}

type ActivationCandidateRequest = {
  slug: string;
  version: string;
  source: string;
  activationId?: string;
  previousActivationId?: string | null;
  generation?: number;
  verifyJwt?: boolean;
};

type ActivationCandidate = {
  activationId: string;
  manifest: string;
};

async function installActivationCandidate(
  request: ActivationCandidateRequest,
): Promise<ActivationCandidate> {
  const activationId = request.activationId ?? randomUUID();
  const versionRoot = join(projectRoot, ".versions", request.slug, request.version);
  const sourceRoot = join(versionRoot, "src");
  await mkdir(sourceRoot, { recursive: true });
  const artifactSha256 = createHash("sha256").update(request.source).digest("hex");
  await Promise.all([
    writeFile(join(versionRoot, "index.js"), request.source),
    writeFile(join(versionRoot, `index.${artifactSha256.slice(0, 16)}.js`), request.source),
    writeFile(join(sourceRoot, ".supacloud-entry.js"), request.source),
  ]);
  const manifest = JSON.stringify({
    verify_jwt: request.verifyJwt ?? false,
    version: request.version,
    _supacloud_activation: {
      schema: "supacloud.edge-function-activation.v1",
      activation_id: activationId,
      activation_generation: request.generation ?? 1,
      previous_activation_id: request.previousActivationId ?? null,
      target_state: "active",
      artifact_sha256: artifactSha256,
    },
  });
  const generationRoot = join(projectRoot, ".activation-generations", request.slug);
  await mkdir(generationRoot, { recursive: true });
  await writeFile(join(generationRoot, `${activationId}.json`), manifest);
  return { activationId, manifest };
}

type ActivationControlRequest = {
  slug: string;
  activationId: string;
  action: "begin" | "preheat" | "commit" | "abort" | "status";
  version?: string;
};

async function activationControl(request: ActivationControlRequest): Promise<Response> {
  const headers = {
    "x-supacloud-internal-auth": `Bearer ${INTERNAL_TOKEN}`,
    "x-supacloud-activation-id": request.activationId,
    ...(request.version ? { "x-supacloud-function-version": request.version } : {}),
  };
  if (request.action === "preheat") {
    return fetch(`${edgeBaseUrl}/preheat/${PROJECT_REF}/${request.slug}`, {
      method: "POST",
      headers,
    });
  }
  return fetch(
    `${edgeBaseUrl}/internal/function-activation/${PROJECT_REF}/${request.slug}/${request.action}`,
    { method: request.action === "status" ? "GET" : "POST", headers },
  );
}

async function publishActivationCandidate(slug: string, candidate: ActivationCandidate): Promise<void> {
  await writeFunctionConfig(slug, candidate.manifest);
}

async function resetActivationBaseline(slug: string): Promise<void> {
  await rm(join(projectRoot, `${slug}.config.json`), { force: true });
  await invalidateFunctionConfig(slug);
}

async function invokeAnonymous(slug: string): Promise<Response> {
  return fetch(`${edgeBaseUrl}/functions/v1/${slug}`, {
    headers: { "x-project-ref": PROJECT_REF },
  });
}

async function installActivationCandidateWithStaticAsset(
  slug: string,
  source: string,
  asset: string,
): Promise<ActivationCandidate> {
  const candidate = await installActivationCandidate({ slug, version: "1", source, verifyJwt: false });
  const assetPath = join(projectRoot, ".versions", slug, "1", "src", "public", "message.txt");
  await mkdir(dirname(assetPath), { recursive: true });
  await writeFile(assetPath, asset);
  return candidate;
}

function reserveEdgePort(): number {
  const reservation = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("reserved"),
  });
  const port = reservation.port;
  reservation.stop(true);
  return port;
}

function isConnectionRefused(error: unknown): boolean {
  if (!(error instanceof Error) || !("code" in error)) return false;
  return error.code === "ConnectionRefused" || error.code === "ECONNREFUSED";
}

async function waitForEdgeRuntime(): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (edgeProcess?.exitCode !== null) break;
    try {
      if ((await fetch(`${edgeBaseUrl}/health`)).ok) return;
    } catch (error) {
      if (!isConnectionRefused(error)) throw error;
    }
    await Bun.sleep(25);
  }
  throw new Error("Edge Runtime test server did not become healthy");
}

async function invokeForeground(slug: string): Promise<Response> {
  return fetch(`${edgeBaseUrl}/functions/v1/${slug}`, {
    headers: {
      "x-project-ref": PROJECT_REF,
      apikey: SERVICE_ROLE_KEY,
    },
  });
}

type BackgroundEnvelope = {
  status: number;
  headers: Record<string, string>;
  bodyText: string;
};

async function invokeBackground(slug: string): Promise<BackgroundEnvelope> {
  const response = await fetch(`${edgeBaseUrl}/internal/background/${PROJECT_REF}/${slug}`, {
    method: "POST",
    headers: { "x-supacloud-internal-auth": `Bearer ${INTERNAL_TOKEN}` },
  });
  expect(response.status).toBe(200);
  return response.json() as Promise<BackgroundEnvelope>;
}

async function invalidateFunctionConfig(slug: string): Promise<void> {
  const response = await fetch(`${edgeBaseUrl}/invalidate/${PROJECT_REF}/${slug}`, {
    method: "POST",
    headers: { "x-supacloud-internal-auth": `Bearer ${INTERNAL_TOKEN}` },
  });
  expect(response.status).toBe(200);
}

async function activationGenerationReadCount(): Promise<number> {
  const logFile = Bun.file(activationGenerationReadLog);
  if (!await logFile.exists()) return 0;
  return (await logFile.text()).split("\n").filter(Boolean).length;
}

async function stopEdgeRuntime(): Promise<void> {
  if (!edgeProcess) return;
  if (edgeProcess.exitCode === null) edgeProcess.kill("SIGTERM");
  const timeout = Symbol("timeout");
  const exitCode = await Promise.race([
    edgeProcess.exited,
    Bun.sleep(3_000).then(() => timeout),
  ]);
  if (exitCode === timeout) {
    edgeProcess.kill("SIGKILL");
    await edgeProcess.exited;
  }
}

function startManagementServer(): Bun.Server<undefined> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => Response.json({
        SUPACLOUD_AUTH_RUNTIME_MODE: "local",
        SUPABASE_SERVICE_ROLE_KEY: SERVICE_ROLE_KEY,
      }, {
        headers: {
          "x-supacloud-runtime-env-revision": `hmac-sha256:${"e".repeat(64)}`,
        },
      }),
  });
}

function edgeRuntimeEnvironment(
  edgePort: number,
  managementPort: number,
): Record<string, string | undefined> {
  const statFailures = Object.fromEntries(STAT_RACE_FAILURES.map(([slug, code]) => [
    join(projectRoot, ".versions", slug, "7", "src", ".supacloud-entry.js"),
    code,
  ]));
  return {
    ...process.env,
    EDGE_RUNTIME_HOST: "127.0.0.1",
    EDGE_RUNTIME_PORT: String(edgePort),
    EDGE_RUNTIME_MASTER_KEY: INTERNAL_TOKEN,
    EDGE_FUNCTIONS_DIR: join(fixtureRoot, "functions"),
    EDGE_FUNCTIONS_BASE_DIR: join(fixtureRoot, "functions"),
    MANAGEMENT_API_URL: `http://127.0.0.1:${managementPort}`,
    TENANTS_DIR: join(fixtureRoot, "tenants"),
    WORKER_POOL_SIZE: "1",
    BACKGROUND_WORKER_POOL_SIZE: "1",
    // Pin the foreground ceiling to the warm size so tests that depend on a
    // request waiting in the queue keep their deterministic premise.
    EDGE_MAX_FUNCTION_CONCURRENCY: "1",
    EDGE_TEST_REALPATH_STAT_FAILURES: JSON.stringify(statFailures),
    EDGE_TEST_ACTIVATION_GENERATION_READ_LOG: activationGenerationReadLog,
  };
}

function startEdgeRuntime(managementPort: number): void {
  const edgePort = reserveEdgePort();
  edgeBaseUrl = `http://127.0.0.1:${edgePort}`;
  edgeProcess = Bun.spawn([
    process.execPath,
    "--preload",
    join(import.meta.dir, "server-function-config-race.preload.ts"),
    process.env.SUPACLOUD_EDGE_TEST_ENTRYPOINT || join(import.meta.dir, "server.ts"),
  ], {
    cwd: import.meta.dir,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: edgeRuntimeEnvironment(edgePort, managementPort),
  });
  edgeStdout = new Response(edgeProcess.stdout).text();
  edgeStderr = new Response(edgeProcess.stderr).text();
}

async function initializeServerFixture(): Promise<void> {
  fixtureRoot = await mkdtemp(join(homedir(), ".supacloud-edge-config-contract-"));
  projectRoot = join(fixtureRoot, "functions", PROJECT_REF);
  activationGenerationReadLog = join(fixtureRoot, "activation-generation-reads.log");
  await mkdir(projectRoot, { recursive: true });
  projectRoot = await realpath(projectRoot);
  managementServer = startManagementServer();
  startEdgeRuntime(managementServer.port);
  await waitForEdgeRuntime();
}

async function expectInvalidConfigFailsClosed(slug: string, rawConfig: string): Promise<void> {
  const staleBody = `stale-${slug}`;
  await writeLegacyFunction(slug, staleBody);
  await writeFunctionConfig(slug, rawConfig);

  await expectActivationFailsClosed(slug, staleBody);
}

async function expectActivationFailsClosed(slug: string, forbiddenBody: string): Promise<void> {
  const foreground = await invokeForeground(slug);
  expect(foreground.status).toBe(500);
  expect(foreground.headers.has("x-supacloud-function-version")).toBe(false);
  expect(await foreground.text()).not.toContain(forbiddenBody);

  const background = await invokeBackground(slug);
  expect(background.status).toBe(500);
  expect(background.headers["x-supacloud-function-version"]).toBeUndefined();
  expect(background.bodyText).not.toContain(forbiddenBody);
}

async function installValidFunction(
  slug: string,
  version: string | null,
  body: string,
): Promise<void> {
  if (version === null) {
    await writeLegacyFunction(slug, body);
    return;
  }
  await writeVersionedFunction(slug, version, body);
  await writeFunctionConfig(slug, JSON.stringify({ verify_jwt: false, version }));
}

async function expectValidFunctionResponse(
  slug: string,
  body: string,
  responseVersion: string | null,
): Promise<void> {
  const foreground = await invokeForeground(slug);
  expect(foreground.status).toBe(200);
  expect(foreground.headers.get("x-supacloud-function-version")).toBe(responseVersion);
  expect(await foreground.text()).toBe(body);

  const background = await invokeBackground(slug);
  expect(background.status).toBe(200);
  expect(background.headers["x-supacloud-function-version"] ?? null).toBe(responseVersion);
  expect(background.bodyText).toBe(body);
}

async function expectCrossVersionSymlinkFailsClosed(): Promise<void> {
  const slug = "cross_version";
  const forbiddenBody = "executed-v8";
  await writeVersionedFunction(slug, "8", forbiddenBody);
  const versionSevenRoot = join(projectRoot, ".versions", slug, "7");
  await mkdir(versionSevenRoot, { recursive: true });
  await symlink(
    join(projectRoot, ".versions", slug, "8", "index.js"),
    join(versionSevenRoot, "index.js"),
  );
  await writeFunctionConfig(slug, '{"verify_jwt":false,"version":"7"}');
  await expectActivationFailsClosed(slug, forbiddenBody);
}

async function expectCrossSlugSymlinkFailsClosed(): Promise<void> {
  const slug = "cross_slug";
  const targetSlug = "cross_slug_target";
  const forbiddenBody = "executed-other-slug";
  await writeVersionedFunction(targetSlug, "7", forbiddenBody);
  const versionRoot = join(projectRoot, ".versions", slug, "7");
  await mkdir(versionRoot, { recursive: true });
  await symlink(
    join(projectRoot, ".versions", targetSlug, "7", "index.js"),
    join(versionRoot, "index.js"),
  );
  await writeFunctionConfig(slug, '{"verify_jwt":false,"version":"7"}');
  await expectActivationFailsClosed(slug, forbiddenBody);
}

async function expectLegacySymlinkFailsClosed(): Promise<void> {
  const slug = "legacy_symlink";
  const targetSlug = "legacy_symlink_target";
  const forbiddenBody = "executed-legacy-target";
  await writeLegacyFunction(targetSlug, forbiddenBody);
  await symlink(join(projectRoot, `${targetSlug}.ts`), join(projectRoot, `${slug}.ts`));
  await expectActivationFailsClosed(slug, forbiddenBody);
}

async function installInvalidPreferredArtifact(
  slug: string,
  fallbackBody: string,
  artifactKind: "directory" | "fifo",
): Promise<void> {
  await writeVersionedFunction(slug, "7", fallbackBody);
  const sourceRoot = join(projectRoot, ".versions", slug, "7", "src");
  const preferredArtifact = join(sourceRoot, ".supacloud-entry.js");
  await mkdir(sourceRoot, { recursive: true });
  if (artifactKind === "directory") {
    await mkdir(preferredArtifact);
  } else {
    const creation = Bun.spawnSync(["mkfifo", preferredArtifact], { stderr: "pipe" });
    expect(creation.exitCode).toBe(0);
  }
  await writeFunctionConfig(slug, '{"verify_jwt":false,"version":"7"}');
}

async function installStatRaceFunction(slug: string, fallbackBody: string): Promise<void> {
  await writeVersionedFunction(slug, "7", fallbackBody);
  const sourceRoot = join(projectRoot, ".versions", slug, "7", "src");
  await mkdir(sourceRoot, { recursive: true });
  await writeFile(join(sourceRoot, ".supacloud-entry.js"), functionSource("preferred-body"));
  await writeFunctionConfig(slug, '{"verify_jwt":false,"version":"7"}');
}

beforeAll(initializeServerFixture);

afterAll(async () => {
  await stopEdgeRuntime();
  managementServer?.stop(true);
  await Promise.all([edgeStdout, edgeStderr]);
  if (fixtureRoot) await rm(fixtureRoot, { recursive: true, force: true });
});

describe("Edge Runtime background dispatch", () => {
  test("dispatches a background invocation with a non-POST method", async () => {
    const slug = "background_method";
    await writeFile(
      join(projectRoot, `${slug}.ts`),
      "export default (req) => new Response(req.method);\n",
    );

    const response = await fetch(`${edgeBaseUrl}/internal/background/${PROJECT_REF}/${slug}`, {
      method: "GET",
      headers: { "x-supacloud-internal-auth": `Bearer ${INTERNAL_TOKEN}` },
    });

    // The dispatch route answers with the execution envelope, so a GET reaches
    // the function instead of the route returning 404. The function body itself
    // is covered by the foreground/background fixture tests.
    expect(response.status).toBe(200);
    const envelope = await response.json() as BackgroundEnvelope;
    expect(typeof envelope.status).toBe("number");
    expect(envelope).toHaveProperty("bodyText");
    expect(envelope).toHaveProperty("logs");
  });

  test("requires internal auth on a non-POST background dispatch", async () => {
    const response = await fetch(`${edgeBaseUrl}/internal/background/${PROJECT_REF}/background_method`, {
      method: "GET",
    });
    expect(response.status).toBe(401);
  });
});

describe("Edge Runtime function config boundary", () => {
  test("advertises project release capability and fails closed on corrupt project authority", async () => {
    const capability = await fetch(`${edgeBaseUrl}/internal/runtime-activation-epoch`, {
      headers: { "x-supacloud-internal-auth": INTERNAL_TOKEN },
    });
    expect((await capability.json()).project_release_schema).toBe("supacloud.project-function-release.v1");
    await writeLegacyFunction("release_corrupt", "must-not-run");
    await writeFile(join(projectRoot, PROJECT_RELEASE_FILE), "{invalid");
    try { await expectActivationFailsClosed("release_corrupt", "must-not-run"); }
    finally { await rm(join(projectRoot, PROJECT_RELEASE_FILE)); }
  });

  test("does not fall back to an omitted legacy activation after an exact release", async () => {
    const slug = "release_omitted";
    const candidate = await installActivationCandidate({ slug, version: "1", source: functionSource("must-not-run") });
    await publishActivationCandidate(slug, candidate);
    const release: ProjectRelease = {
      schema: "supacloud.project-function-release.v1",
      project_ref: PROJECT_REF,
      mutation_id: randomUUID(),
      request_fingerprint: "a".repeat(64),
      members: {},
    };
    const manifestPath = join(projectRoot, PROJECT_RELEASE_FILE);
    await replaceEdgeFunctionActivationManifest({
      manifestPath,
      config: release,
      authority: releaseAuthority(release, null),
    });
    try {
      const response = await invokeAnonymous(slug);
      expect(response.status).toBe(404);
    } finally {
      await rm(manifestPath, { force: true });
      await resetActivationBaseline(slug);
    }
  });

  test.skipIf(process.platform !== "linux")("resolves both release members after one authority rename and runtime restart", async () => {
    const first = await installActivationCandidate({ slug: "release_first", version: "1", source: functionSource("first") });
    const second = await installActivationCandidate({ slug: "release_second", version: "1", source: functionSource("second") });
    const members = Object.fromEntries([["release_first", first], ["release_second", second]].map(([slug, entry]) => {
      const raw = JSON.parse((entry as ActivationCandidate).manifest);
      const { _supacloud_activation: authority, ...config } = raw;
      return [slug, { config, authority }];
    }));
    const release: ProjectRelease = {
      schema: "supacloud.project-function-release.v1", project_ref: PROJECT_REF,
      mutation_id: randomUUID(), request_fingerprint: "a".repeat(64), members,
    };
    const manifestPath = join(projectRoot, PROJECT_RELEASE_FILE);
    await replaceEdgeFunctionActivationManifest({ manifestPath, config: release, authority: releaseAuthority(release, null) });
    try {
      await expectValidFunctionResponse("release_first", "first", "1");
      await expectValidFunctionResponse("release_second", "second", "1");
      await stopEdgeRuntime();
      await Promise.all([edgeStdout, edgeStderr]);
      startEdgeRuntime(managementServer!.port);
      await waitForEdgeRuntime();
      await expectValidFunctionResponse("release_first", "first", "1");
      await expectValidFunctionResponse("release_second", "second", "1");
    } finally { await rm(manifestPath); }
  });
  test("fails closed for malformed config without executing stale aliases", async () => {
    const invalidConfigs = [
      ["numeric", '{"verify_jwt":false,"version":1}'],
      ["malformed", "{"],
      ["array", "[]"],
      ["null", "null"],
      ["empty", '{"verify_jwt":false,"version":""}'],
      ["leading_zero", '{"verify_jwt":false,"version":"01"}'],
      ["unsafe", '{"verify_jwt":false,"version":"9007199254740992"}'],
    ] as const;

    for (const [slug, rawConfig] of invalidConfigs) {
      await expectInvalidConfigFailsClosed(slug, rawConfig);
    }
  });

  test("serves only the configured manifest-less, v0, and positive artifacts", async () => {
    const fixtures = [
      ["legacy", null, "legacy-body", null],
      ["legacy_zero", "0", "legacy-zero-body", null],
      ["positive", "7", "positive-body", "7"],
    ] as const;

    for (const [slug, version, body, responseVersion] of fixtures) {
      await installValidFunction(slug, version, body);
      await expectValidFunctionResponse(slug, body, responseVersion);
    }
  });

  test("does not cache invalid config as a manifest-less activation", async () => {
    const slug = "cache_recovery";
    await writeLegacyFunction(slug, "stale-cache-alias");
    await writeFunctionConfig(slug, '{"verify_jwt":false,"version":1}');
    expect((await invokeForeground(slug)).status).toBe(500);

    await writeVersionedFunction(slug, "3", "immutable-v3");
    await writeFunctionConfig(slug, '{"verify_jwt":false,"version":"3"}');
    const recovered = await invokeForeground(slug);
    expect(recovered.status).toBe(200);
    expect(recovered.headers.get("x-supacloud-function-version")).toBe("3");
    expect(await recovered.text()).toBe("immutable-v3");

    await writeFunctionConfig(slug, '{"verify_jwt":false,"version":"01"}');
    await invalidateFunctionConfig(slug);
    const invalidated = await invokeForeground(slug);
    expect(invalidated.status).toBe(500);
    expect(await invalidated.text()).not.toContain("stale-cache-alias");
  });

  test("rejects cross-version and cross-slug artifact symlinks", async () => {
    await expectCrossVersionSymlinkFailsClosed();
    await expectCrossSlugSymlinkFailsClosed();
    await expectLegacySymlinkFailsClosed();
  });

  test("rejects an authenticated preheat traversal before activation generation I/O", async () => {
    const readsBeforeRequest = await activationGenerationReadCount();
    const response = await fetch(
      `${edgeBaseUrl}/preheat/${PROJECT_REF}/${encodeURIComponent("../escape")}`,
      {
        method: "POST",
        headers: {
          "x-supacloud-internal-auth": `Bearer ${INTERNAL_TOKEN}`,
          "x-supacloud-activation-id": randomUUID(),
        },
      },
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Invalid project reference or function slug" });
    expect(await activationGenerationReadCount()).toBe(readsBeforeRequest);
  });

  test("rejects a preferred artifact directory instead of executing a fallback", async () => {
    const fallbackBody = "directory-fallback-must-not-run";
    await installInvalidPreferredArtifact("preferred_directory", fallbackBody, "directory");
    await expectActivationFailsClosed("preferred_directory", fallbackBody);
  });

  test.skipIf(process.platform === "win32")(
    "rejects a preferred artifact FIFO instead of executing a fallback",
    async () => {
      const fallbackBody = "fifo-fallback-must-not-run";
      await installInvalidPreferredArtifact("preferred_fifo", fallbackBody, "fifo");
      await expectActivationFailsClosed("preferred_fifo", fallbackBody);
    },
  );

  test.skipIf(process.platform !== "linux").each(STAT_RACE_FAILURES)(
    "fails closed for %s when descriptor-bound open returns %s",
    async (slug) => {
      const fallbackBody = `${slug}-fallback-must-not-run`;
      await installStatRaceFunction(slug, fallbackBody);
      const foreground = await invokeForeground(slug);
      expect(foreground.status).toBe(500);
      expect(foreground.headers.has("x-supacloud-function-version")).toBe(false);
      expect(await foreground.text()).not.toContain(fallbackBody);
    },
  );

  test.skipIf(process.platform !== "linux")(
    "fences requests until the immutable candidate is preheated and committed",
    async () => {
    const slug = "activation_candidate";
    const candidateBody = "candidate-policy-visible-only-after-commit";
    await resetActivationBaseline(slug);
    const candidate = await installActivationCandidate({
      slug,
      version: "1",
      source: functionSource(candidateBody),
      verifyJwt: false,
    });
    let committed = false;

    try {
      const begun = await activationControl({
        slug,
        activationId: candidate.activationId,
        action: "begin",
      });
      expect(begun.status).toBe(200);
      expect(await begun.json()).toMatchObject({ state: "fenced" });

      const fencedBeforePreheat = await invokeAnonymous(slug);
      expect(fencedBeforePreheat.status).toBe(503);
      expect(await fencedBeforePreheat.text()).not.toContain(candidateBody);

      const preheated = await activationControl({
        slug,
        activationId: candidate.activationId,
        action: "preheat",
        version: "1",
      });
      expect(preheated.status).toBe(200);
      expect(await preheated.json()).toMatchObject({ success: true });
      expect((await invokeAnonymous(slug)).status).toBe(503);

      await publishActivationCandidate(slug, candidate);
      const committedResponse = await activationControl({
        slug,
        activationId: candidate.activationId,
        action: "commit",
      });
      expect(committedResponse.status).toBe(200);
      expect(await committedResponse.json()).toMatchObject({ state: "committed" });
      committed = true;

      const active = await invokeAnonymous(slug);
      expect(active.status).toBe(200);
      expect(await active.text()).toBe(candidateBody);
    } finally {
      if (!committed) {
        await activationControl({
          slug,
          activationId: candidate.activationId,
          action: "abort",
        });
      }
    }
    },
  );

  test.skipIf(process.platform !== "linux")(
    "serves an attested multi-file Function static asset after activation",
    async () => {
      const slug = "activation_static_asset";
      await resetActivationBaseline(slug);
      const candidate = await installActivationCandidateWithStaticAsset(
        slug,
        `
          export default async () => new Response(
            await Bun.file(import.meta.dir + "/public/message.txt").text(),
          );
        `,
        "asset-from-attested-source",
      );
      let committed = false;

      try {
        expect((await activationControl({
          slug,
          activationId: candidate.activationId,
          action: "begin",
        })).status).toBe(200);
        expect((await activationControl({
          slug,
          activationId: candidate.activationId,
          action: "preheat",
          version: "1",
        })).status).toBe(200);
        await publishActivationCandidate(slug, candidate);
        expect((await activationControl({
          slug,
          activationId: candidate.activationId,
          action: "commit",
        })).status).toBe(200);
        committed = true;

        const response = await invokeAnonymous(slug);
        expect(response.status).toBe(200);
        expect(await response.text()).toBe("asset-from-attested-source");
      } finally {
        if (!committed) {
          await activationControl({ slug, activationId: candidate.activationId, action: "abort" });
        }
      }
    },
  );

  test.skipIf(process.platform !== "linux").each(["replacement", "symlink"] as const)(
    "rejects an attested source entry %s before activation",
    async (mutation) => {
      const slug = `activation_source_${mutation}`;
      const authoritySource = functionSource("authority-must-not-be-replaced");
      const candidate = await installActivationCandidate({
        slug,
        version: "1",
        source: authoritySource,
        verifyJwt: false,
      });
      const versionRoot = join(projectRoot, ".versions", slug, "1");
      const sourceEntry = join(versionRoot, "src", ".supacloud-entry.js");

      if (mutation === "replacement") {
        await writeFile(sourceEntry, functionSource("replacement-must-not-run"));
      } else {
        await rm(sourceEntry);
        await symlink(join(versionRoot, "index.js"), sourceEntry);
      }

      try {
        expect((await activationControl({
          slug,
          activationId: candidate.activationId,
          action: "begin",
        })).status).toBe(200);
        const preheat = await activationControl({
          slug,
          activationId: candidate.activationId,
          action: "preheat",
          version: "1",
        });
        expect(preheat.status).toBe(400);
        expect(await preheat.text()).not.toContain("replacement-must-not-run");
      } finally {
        await activationControl({ slug, activationId: candidate.activationId, action: "abort" });
      }
    },
  );

  test.skipIf(process.platform !== "linux")(
    "rejects a foreign activation without replacing the global lease",
    async () => {
    await Promise.all([
      resetActivationBaseline("lease_first"),
      resetActivationBaseline("lease_second"),
    ]);
    const first = await installActivationCandidate({
      slug: "lease_first",
      version: "1",
      source: functionSource("first"),
    });
    const second = await installActivationCandidate({
      slug: "lease_second",
      version: "1",
      source: functionSource("second"),
    });
    await activationControl({
      slug: "lease_first",
      activationId: first.activationId,
      action: "begin",
    });

    try {
      const rejected = await activationControl({
        slug: "lease_second",
        activationId: second.activationId,
        action: "begin",
      });
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toMatchObject({
        activation_id: second.activationId,
        state: "uncertain",
      });
      const retained = await activationControl({
        slug: "lease_first",
        activationId: first.activationId,
        action: "status",
      });
      expect(retained.status).toBe(200);
      expect(await retained.json()).toMatchObject({ state: "fenced" });
    } finally {
      await activationControl({
        slug: "lease_first",
        activationId: first.activationId,
        action: "abort",
      });
    }
    },
  );

  test.skipIf(process.platform !== "linux")(
    "cancels queued requests when an activation fence begins",
    async () => {
    const slug = "activation_queue";
    const slowSource = `
      export default async () => {
        await Bun.sleep(350);
        return new Response("slow-active");
      };
    `;
    await writeVersionedFunction(slug, "1", "unused");
    await writeFile(join(projectRoot, ".versions", slug, "1", "index.js"), slowSource);
    await writeFunctionConfig(slug, JSON.stringify({ verify_jwt: false, version: "1" }));
    const candidate = await installActivationCandidate({
      slug,
      version: "2",
      source: functionSource("replacement"),
    });

    const executing = invokeForeground(slug);
    await Bun.sleep(40);
    const queued = invokeForeground(slug);
    await Bun.sleep(20);
    const begin = activationControl({
      slug,
      activationId: candidate.activationId,
      action: "begin",
    });

    try {
      const cancelled = await queued;
      expect(cancelled.status).toBe(503);
      expect(await cancelled.json()).toMatchObject({ code: "RUNTIME_ENV_INVALIDATED" });
      expect((await executing).status).toBe(200);
      const begun = await begin;
      expect(begun.status).toBe(200);
      expect(await begun.json()).toMatchObject({ state: "fenced", cancelled_queued: 1 });
    } finally {
      await activationControl({
        slug,
        activationId: candidate.activationId,
        action: "abort",
      });
    }
    },
  );

  test.skipIf(process.platform !== "linux")(
    "recovers committed activation identity after an Edge Runtime restart",
    async () => {
    const slug = "activation_restart";
    const body = "committed-after-restart";
    await resetActivationBaseline(slug);
    const candidate = await installActivationCandidate({
      slug,
      version: "1",
      source: functionSource(body),
    });
    await activationControl({ slug, activationId: candidate.activationId, action: "begin" });
    await activationControl({
      slug,
      activationId: candidate.activationId,
      action: "preheat",
      version: "1",
    });
    await publishActivationCandidate(slug, candidate);
    await activationControl({ slug, activationId: candidate.activationId, action: "commit" });

    await stopEdgeRuntime();
    startEdgeRuntime(managementServer!.port);
    await waitForEdgeRuntime();

    const status = await activationControl({
      slug,
      activationId: candidate.activationId,
      action: "status",
    });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ state: "committed" });
    const active = await invokeAnonymous(slug);
    expect(active.status).toBe(200);
    expect(await active.text()).toBe(body);
    },
  );
});
