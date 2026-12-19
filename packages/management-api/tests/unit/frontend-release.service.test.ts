import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { createFrontendTarZstd } from "@supacloud/delivery/frontend-archive";
import {
  FrontendReleaseError,
  FrontendReleaseService,
  type FrontendReleaseActivation,
} from "../../src/services/frontend-release.service";
import type { FrontendReleaseStorage } from "../../src/services/frontend-release-storage";
import type {
  BeginProjectMutationInput,
  BeginProjectMutationResult,
  ClaimProjectMutationInput,
  ClaimProjectMutationResult,
  CompleteProjectMutationFailureInput,
  CompleteProjectMutationSuccessInput,
  ProjectMutationState,
} from "../../src/services/project-mutation.service";

const PROJECT_REF = "abcdefghijklmnopqrst";
const DEPLOYMENT_ID = "example-web";
const MUTATION_ID = "00000000-0000-4000-8000-000000000001";
const SECOND_MUTATION_ID = "00000000-0000-4000-8000-000000000002";
const THIRD_MUTATION_ID = "00000000-0000-4000-8000-000000000003";
const FIXED_TIME = "2026-08-12T00:00:00.000Z";
const roots = new Set<string>();

interface StoredMutation {
  begin: BeginProjectMutationInput;
  state: ProjectMutationState;
  leaseToken: string | null;
}

function mutationState(
  begin: BeginProjectMutationInput,
  overrides: Partial<ProjectMutationState> = {},
): ProjectMutationState {
  return {
    projectRef: begin.projectRef,
    mutationId: begin.mutationId,
    operation: begin.operation,
    resourceKey: `v1/frontend_release/${Buffer.from(DEPLOYMENT_ID).toString("base64url")}`,
    requestFingerprint: begin.requestFingerprint,
    principal: begin.principal,
    status: "pending",
    checkpoint: {},
    receipt: null,
    responseStatus: null,
    failureCode: null,
    leaseOwner: null,
    leaseExpiresAt: null,
    fencingEpoch: 0,
    completedAt: null,
    createdAt: FIXED_TIME,
    updatedAt: FIXED_TIME,
    ...overrides,
  };
}

class MemoryMutations {
  readonly mutations = new Map<string, StoredMutation>();
  readonly events: string[] = [];
  rejectNextLease = false;
  leaseDepth = 0;
  corruptNextSuccessJournal?: (state: ProjectMutationState) => ProjectMutationState;

  private async begin(input: BeginProjectMutationInput): Promise<BeginProjectMutationResult> {
    const stored = this.mutations.get(input.mutationId);
    if (stored) {
      if (stored.begin.requestFingerprint !== input.requestFingerprint) return { kind: "fingerprint_conflict" };
      if (JSON.stringify(stored.begin.principal) !== JSON.stringify(input.principal)) return { kind: "principal_conflict" };
      return { kind: "replay", mutation: stored.state };
    }
    const state = mutationState(input);
    this.mutations.set(input.mutationId, { begin: input, state, leaseToken: null });
    return { kind: "started", mutation: state };
  }

  private async claim(input: ClaimProjectMutationInput): Promise<ClaimProjectMutationResult> {
    const stored = this.mutations.get(input.mutationId);
    if (!stored) return { kind: "not_found" };
    if (["succeeded", "failed_terminal", "outcome_unknown"].includes(stored.state.status)) {
      return { kind: "terminal", mutation: stored.state };
    }
    stored.leaseToken = input.leaseToken;
    stored.state = {
      ...stored.state,
      status: "running",
      leaseOwner: input.leaseOwner,
      leaseExpiresAt: "2026-08-12T00:05:00.000Z",
      fencingEpoch: stored.state.fencingEpoch + 1,
      completedAt: null,
    };
    return { kind: "claimed", mutation: stored.state };
  }

  async beginAndClaim(
    begin: BeginProjectMutationInput,
    claim: Omit<ClaimProjectMutationInput, "projectRef" | "mutationId"> & {
      initialCheckpoint?: Record<string, unknown>;
    },
  ): Promise<{ begun: BeginProjectMutationResult; claimed?: ClaimProjectMutationResult }> {
    const begun = await this.begin(begin);
    if (begun.kind !== "started" && begun.kind !== "replay") return { begun };
    if (begun.kind === "replay" && ["succeeded", "failed_terminal", "outcome_unknown"].includes(
      begun.mutation.status,
    )) return { begun };
    const claimed = await this.claim({ projectRef: begin.projectRef, mutationId: begin.mutationId, ...claim });
    if (begun.kind === "started" && claimed.kind === "claimed") {
      if (!claim.initialCheckpoint) throw new Error("initial checkpoint required");
      const stored = this.mutations.get(begin.mutationId)!;
      stored.state = { ...stored.state, checkpoint: claim.initialCheckpoint };
    }
    return {
      begun,
      claimed,
    };
  }

  async checkpoint(input: {
    mutationId: string;
    leaseToken: string;
    fencingEpoch: number;
    checkpoint: Record<string, unknown>;
  }): Promise<"updated" | "lease_lost"> {
    const stored = this.mutations.get(input.mutationId);
    if (!stored || stored.leaseToken !== input.leaseToken
      || stored.state.fencingEpoch !== input.fencingEpoch) return "lease_lost";
    stored.state = { ...stored.state, checkpoint: input.checkpoint };
    return "updated";
  }

  async completeSuccess(input: CompleteProjectMutationSuccessInput): Promise<"updated" | "lease_lost"> {
    const stored = this.mutations.get(input.mutationId);
    if (!stored || stored.leaseToken !== input.leaseToken
      || stored.state.fencingEpoch !== input.fencingEpoch) return "lease_lost";
    const successfulState: ProjectMutationState = {
      ...stored.state,
      status: "succeeded",
      receipt: input.receipt,
      responseStatus: input.responseStatus,
      failureCode: null,
      leaseOwner: null,
      leaseExpiresAt: null,
      completedAt: FIXED_TIME,
    };
    stored.state = this.corruptNextSuccessJournal?.(successfulState) ?? successfulState;
    delete this.corruptNextSuccessJournal;
    stored.leaseToken = null;
    return "updated";
  }

  async completeFailure(input: CompleteProjectMutationFailureInput): Promise<"updated" | "lease_lost"> {
    const stored = this.mutations.get(input.mutationId);
    if (!stored || stored.leaseToken !== input.leaseToken
      || stored.state.fencingEpoch !== input.fencingEpoch) return "lease_lost";
    stored.state = {
      ...stored.state,
      status: input.status,
      receipt: input.receipt ?? {},
      responseStatus: input.responseStatus ?? null,
      failureCode: input.failureCode,
      leaseOwner: null,
      leaseExpiresAt: null,
      completedAt: FIXED_TIME,
    };
    stored.leaseToken = null;
    return "updated";
  }

  async read(_projectRef: string, mutationId: string): Promise<ProjectMutationState | null> {
    return this.mutations.get(mutationId)?.state ?? null;
  }

  async activeForDeployment(): Promise<ProjectMutationState | null> {
    return [...this.mutations.values()].find((stored) =>
      ["pending", "running", "failed_retryable", "outcome_unknown"].includes(stored.state.status))?.state ?? null;
  }

  async withLease<T>(input: {
    mutationId: string;
    leaseToken: string;
    fencingEpoch: number;
  }, operation: () => Promise<T>): Promise<{ kind: "executed"; value: T } | { kind: "lease_lost" }> {
    if (this.rejectNextLease) {
      this.rejectNextLease = false;
      return { kind: "lease_lost" };
    }
    const stored = this.mutations.get(input.mutationId);
    if (!stored || stored.leaseToken !== input.leaseToken
      || stored.state.fencingEpoch !== input.fencingEpoch || stored.state.status !== "running") {
      return { kind: "lease_lost" };
    }
    this.leaseDepth += 1;
    this.events.push(`lease:enter:${this.leaseDepth}`);
    try {
      return { kind: "executed", value: await operation() };
    } finally {
      this.events.push(`lease:exit:${this.leaseDepth}`);
      this.leaseDepth -= 1;
    }
  }
}

class MemoryGateway {
  root: string | null = null;
  releaseId: string | null = null;
  failNext = false;
  failAfterApply = false;
  durabilityUnknownAfterApply = false;
  unreadableAfterFailure = false;
  writeCalls = 0;
  private readFailure = false;

  constructor(private readonly mutations: MemoryMutations) {}

  async configureFrontendRoute(route: { root: string; releaseId?: string }): Promise<void> {
    this.writeCalls += 1;
    this.releaseId = route.releaseId ?? null;
    this.mutations.events.push(`route:configure:${this.mutations.leaseDepth}`);
    if (this.durabilityUnknownAfterApply) {
      this.durabilityUnknownAfterApply = false;
      this.root = route.root;
      throw Object.assign(new Error("gateway durability unknown"), {
        code: "GATEWAY_DURABILITY_UNKNOWN",
      });
    }
    if (this.failAfterApply) {
      this.failAfterApply = false;
      this.root = route.root;
      throw new Error("gateway response lost after apply");
    }
    if (this.failNext) {
      this.failNext = false;
      this.readFailure = this.unreadableAfterFailure;
      throw new Error("gateway failure");
    }
    this.root = route.root;
  }

  async removeFrontendRoute(): Promise<void> {
    this.writeCalls += 1;
    this.mutations.events.push(`route:remove:${this.mutations.leaseDepth}`);
    this.root = null;
  }

  async readFrontendStaticRoot(): Promise<string | null> {
    this.mutations.events.push(`route:read:${this.mutations.leaseDepth}`);
    if (this.readFailure) throw new Error("gateway readback failure");
    return this.root;
  }
}

interface AuthorityWriteProbe {
  count: number;
}

interface Fixture {
  root: string;
  service: FrontendReleaseService;
  gateway: MemoryGateway;
  mutations: MemoryMutations;
  authorityWrites: AuthorityWriteProbe;
  archive: Uint8Array;
  sha256: string;
}

interface FixtureOptions {
  interruption?: (phase: "after_prepared" | "after_authority" | "after_route") => void;
  beforePublish?: (artifactDir: string, finalDir: string) => Promise<void> | void;
  now?: () => Date;
}

function observeAuthorityWrites(
  service: FrontendReleaseService,
  mutations: MemoryMutations,
): AuthorityWriteProbe {
  const storage = (service as unknown as { storage: FrontendReleaseStorage }).storage;
  const writeActiveRelease = storage.writeActiveRelease.bind(storage);
  const probe = { count: 0 };
  storage.writeActiveRelease = async (
    ...args: Parameters<FrontendReleaseStorage["writeActiveRelease"]>
  ): Promise<void> => {
    probe.count += 1;
    mutations.events.push(`authority:write:${mutations.leaseDepth}`);
    await writeActiveRelease(...args);
  };
  return probe;
}

async function stagedArchive(
  service: FrontendReleaseService,
  archive: Uint8Array,
  expectedSha256: string,
) {
  const upload = await service.prepareReleaseUpload(PROJECT_REF, DEPLOYMENT_ID, archive.byteLength);
  try {
    for (let offset = 0; offset < archive.byteLength; offset += 64 * 1024) {
      await upload.write(archive.subarray(offset, offset + 64 * 1024));
    }
    return await upload.finish(expectedSha256);
  } catch (error: unknown) {
    await upload.abort();
    throw error;
  }
}

async function createFixtureRelease(service: FrontendReleaseService, source: Fixture) {
  return service.createRelease(
    PROJECT_REF,
    DEPLOYMENT_ID,
    await stagedArchive(service, source.archive, source.sha256),
  );
}

async function createReleaseWithContent(service: FrontendReleaseService, content: string) {
  const archive = await createFrontendTarZstd(new Map([[
    "index.html",
    new TextEncoder().encode(content),
  ]]));
  const sha = createHash("sha256").update(archive).digest("hex");
  return service.createRelease(
    PROJECT_REF,
    DEPLOYMENT_ID,
    await stagedArchive(service, archive, sha),
  );
}

async function archiveBytes(root: string, content: string): Promise<Uint8Array> {
  const archive = await createFrontendTarZstd(new Map([["index.html", new TextEncoder().encode(content)]]));
  await writeFile(join(root, "site.tar.zst"), archive);
  return archive;
}

async function fixture(
  content = "<!doctype html><title>release</title>",
  options: FixtureOptions = {},
): Promise<Fixture> {
  const root = await mkdtemp(join(homedir(), ".supacloud-frontend-release-test-"));
  roots.add(root);
  await chmod(root, 0o700);
  const deploymentDir = join(root, PROJECT_REF, DEPLOYMENT_ID);
  await mkdir(deploymentDir, { recursive: true, mode: 0o700 });
  await writeFile(join(deploymentDir, "deployment.json"), JSON.stringify({
    id: DEPLOYMENT_ID,
    project_ref: PROJECT_REF,
    name: "Example",
    framework: "static",
    domain: "app.example.test",
    custom_domains: [],
    build_command: "",
    output_dir: ".",
    install_command: "",
    node_version: "20",
    env_vars: {},
    status: "success",
    created_at: FIXED_TIME,
    updated_at: FIXED_TIME,
    deployment_url: "https://app.example.test",
  }));
  const mutations = new MemoryMutations();
  const gateway = new MemoryGateway(mutations);
  const archive = await archiveBytes(root, content);
  const sha = createHash("sha256").update(archive).digest("hex");
  const service = new FrontendReleaseService({
    baseDir: root,
    gateway,
    mutations,
    deploymentLock: async (_projectRef, _deploymentId, operation) => operation(),
    now: options.now ?? (() => new Date(FIXED_TIME)),
    ...(options.interruption === undefined ? {} : { interruption: options.interruption }),
    ...(options.beforePublish === undefined ? {} : { beforePublish: options.beforePublish }),
  });
  return {
    root,
    gateway,
    mutations,
    authorityWrites: observeAuthorityWrites(service, mutations),
    archive,
    sha256: sha,
    service,
  };
}

function activation(
  fixture: Fixture,
  overrides: Partial<Parameters<FrontendReleaseService["activateRelease"]>[0]> = {},
): Parameters<FrontendReleaseService["activateRelease"]>[0] {
  return {
    projectRef: PROJECT_REF,
    deploymentId: DEPLOYMENT_ID,
    releaseId: fixture.sha256,
    expectedActiveReleaseId: "absent",
    expectedActivationId: "absent",
    mutationId: MUTATION_ID,
    principal: { type: "project", id: `project:${PROJECT_REF}` },
    ...overrides,
  };
}

function expectActivation(response: FrontendReleaseActivation, fixture: Fixture): void {
  expect(response.active_release_id).toBe(fixture.sha256);
  expect(response.activation_id).toBe(response.mutation.mutation_id);
  expect(response.release.sha256).toBe(fixture.sha256);
  expect(response.mutation.status).toBe("succeeded");
}

function nextGenerationActivation(fixture: Fixture) {
  return activation(fixture, {
    expectedActiveReleaseId: fixture.sha256,
    expectedActivationId: MUTATION_ID,
    mutationId: SECOND_MUTATION_ID,
  });
}

function staleFirstGenerationActivation(fixture: Fixture) {
  return activation(fixture, {
    expectedActiveReleaseId: fixture.sha256,
    expectedActivationId: MUTATION_ID,
    mutationId: THIRD_MUTATION_ID,
  });
}

interface SuccessfulJournalCorruption {
  name: string;
  corrupt: (state: ProjectMutationState) => ProjectMutationState;
  replayCode: string;
}

const SUCCESSFUL_JOURNAL_CORRUPTIONS: SuccessfulJournalCorruption[] = [
  {
    name: "operation",
    corrupt: (state) => ({ ...state, operation: "frontend.release.delete" }),
    replayCode: "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
  },
  {
    name: "resource key",
    corrupt: (state) => ({ ...state, resourceKey: "v1/frontend_release/YXR0YWNrZXI" }),
    replayCode: "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
  },
  {
    name: "request fingerprint",
    corrupt: (state) => ({ ...state, requestFingerprint: "e".repeat(64) }),
    replayCode: "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
  },
  {
    name: "principal",
    corrupt: (state) => ({ ...state, principal: { type: "project", id: "project:attacker" } }),
    replayCode: "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
  },
  {
    name: "status",
    corrupt: (state) => ({ ...state, status: "failed_terminal" }),
    replayCode: "FRONTEND_RELEASE_MUTATION_FAILED",
  },
  {
    name: "response status",
    corrupt: (state) => ({ ...state, responseStatus: 201 }),
    replayCode: "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
  },
  {
    name: "failure code",
    corrupt: (state) => ({ ...state, failureCode: "CORRUPTED_SUCCESS" }),
    replayCode: "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
  },
  {
    name: "receipt",
    corrupt: (state) => ({ ...state, receipt: {} }),
    replayCode: "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
  },
  {
    name: "checkpoint",
    corrupt: (state) => ({
      ...state,
      checkpoint: { ...state.checkpoint, phase: "authority_applied" },
    }),
    replayCode: "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
  },
];

afterEach(async () => {
  const makeRemovable = async (directory: string): Promise<void> => {
    await chmod(directory, 0o700).catch(() => undefined);
    const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory()) await makeRemovable(join(directory, entry.name));
    }
  };
  await Promise.all([...roots].map(async (root) => {
    await makeRemovable(root);
    await rm(root, { recursive: true, force: true });
  }));
  roots.clear();
});

describe.skipIf(process.platform !== "linux")("FrontendReleaseService", () => {
  test("creates an immutable release, inventories it, and CAS activates it", async () => {
    const prepared = await fixture();
    const created = await createFixtureRelease(prepared.service, prepared);
    expect(created.release_id).toBe(prepared.sha256);
    expect((await prepared.service.listReleases(PROJECT_REF, DEPLOYMENT_ID)).active_release_id).toBeNull();

    const activated = await prepared.service.activateRelease(activation(prepared));
    expectActivation(activated, prepared);
    expect(prepared.gateway.releaseId).toBe(prepared.sha256);
    await expect(prepared.service.activeReleaseId(PROJECT_REF, DEPLOYMENT_ID)).resolves.toBe(prepared.sha256);
    expect(prepared.gateway.root).toBe(join(
      prepared.root,
      PROJECT_REF,
      DEPLOYMENT_ID,
      "releases",
      prepared.sha256,
      "build",
    ));
    const inventory = await prepared.service.listReleases(PROJECT_REF, DEPLOYMENT_ID);
    expect(inventory.active_release_id).toBe(prepared.sha256);
    expect(inventory.releases).toHaveLength(1);

    const active = await prepared.service.activeReleaseSnapshot(PROJECT_REF, DEPLOYMENT_ID);
    expect(active.active_release_id).toBe(prepared.sha256);
    expect(active.active_activation_id).toBe(activated.activation_id);
    expect(active.releases).toHaveLength(1);
    expect(active.next_cursor).toBeNull();
  });

  test("paginates multiple releases in the same release-id order as its cursor", async () => {
    const prepared = await fixture("<!doctype html><title>first</title>");
    const second = await fixture("<!doctype html><title>second</title>");
    const third = await fixture("<!doctype html><title>third</title>");
    const archives = [prepared, second, third];
    for (const candidate of archives) {
      await createFixtureRelease(prepared.service, candidate);
    }

    const expectedIds = archives.map(({ sha256 }) => sha256).sort();
    const firstPage = await prepared.service.listReleases(
      PROJECT_REF,
      DEPLOYMENT_ID,
      { limit: 2 },
    );
    expect(firstPage.releases.map(({ release_id }) => release_id)).toEqual(expectedIds.slice(0, 2));
    const expectedCursor = expectedIds[1];
    if (expectedCursor === undefined || firstPage.next_cursor === null) throw new Error("Missing release cursor");
    expect(firstPage.next_cursor).toBe(expectedCursor);

    const secondPage = await prepared.service.listReleases(
      PROJECT_REF,
      DEPLOYMENT_ID,
      { cursor: firstPage.next_cursor, limit: 2 },
    );
    expect(secondPage.releases.map(({ release_id }) => release_id)).toEqual(expectedIds.slice(2));
    expect(secondPage.next_cursor).toBeNull();
  });

  test("replays the exact successful activation only after receipt and live read-back", async () => {
    const prepared = await fixture();
    await createFixtureRelease(prepared.service, prepared);
    expectActivation(await prepared.service.activateRelease(activation(prepared)), prepared);

    const replay = await prepared.service.activateRelease(activation(prepared));
    expect(replay.mutation.replayed).toBe(true);
    prepared.gateway.root = join(prepared.root, "attacker-controlled");
    await expect(prepared.service.activateRelease(activation(prepared))).rejects.toMatchObject({
      code: "FRONTEND_RELEASE_READBACK_MISMATCH",
    });
  });

  for (const corruption of SUCCESSFUL_JOURNAL_CORRUPTIONS) {
    test(`fails closed for a corrupted successful ${corruption.name} on first completion and replay`, async () => {
      const prepared = await fixture();
      await createFixtureRelease(prepared.service, prepared);
      prepared.mutations.corruptNextSuccessJournal = corruption.corrupt;

      await expect(prepared.service.activateRelease(activation(prepared))).rejects.toMatchObject({
        code: "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
      });
      const authorityWritesAfterCompletion = prepared.authorityWrites.count;
      const gatewayWritesAfterCompletion = prepared.gateway.writeCalls;
      const eventsAfterCompletion = prepared.mutations.events.length;

      await expect(prepared.service.activateRelease(activation(prepared))).rejects.toMatchObject({
        code: corruption.replayCode,
      });
      expect(prepared.authorityWrites.count).toBe(authorityWritesAfterCompletion);
      expect(prepared.gateway.writeCalls).toBe(gatewayWritesAfterCompletion);
      expect(prepared.mutations.events).toHaveLength(eventsAfterCompletion);
    });
  }

  test("rejects stale CAS before changing authority or gateway", async () => {
    const prepared = await fixture();
    await createFixtureRelease(prepared.service, prepared);
    const stale = activation(prepared);
    stale.expectedActiveReleaseId = "f".repeat(64);
    await expect(prepared.service.activateRelease(stale)).rejects.toMatchObject({
      code: "FRONTEND_RELEASE_REVISION_CONFLICT",
      statusCode: 409,
    });
    expect(prepared.gateway.root).toBeNull();
    expect((await prepared.service.listReleases(PROJECT_REF, DEPLOYMENT_ID)).active_release_id).toBeNull();
  });

  test("rejects invalid deployment or release metadata before creating a mutation journal", async () => {
    const prepared = await fixture();
    await expect(prepared.service.activateRelease(activation(prepared))).rejects.toMatchObject({
      code: "FRONTEND_RELEASE_NOT_FOUND",
    });
    expect(prepared.mutations.mutations.size).toBe(0);

    await createFixtureRelease(prepared.service, prepared);
    await writeFile(join(prepared.root, PROJECT_REF, DEPLOYMENT_ID, "deployment.json"), "{}\n");
    await expect(prepared.service.activateRelease(activation(prepared))).rejects.toMatchObject({
      code: "FRONTEND_RELEASE_DEPLOYMENT_INVALID",
    });
    expect(prepared.mutations.mutations.size).toBe(0);
  });

  test("never applies authority or gateway after losing the fenced lease", async () => {
    const prepared = await fixture();
    await createFixtureRelease(prepared.service, prepared);
    prepared.mutations.rejectNextLease = true;

    await expect(prepared.service.activateRelease(activation(prepared))).rejects.toMatchObject({
      code: "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
    });

    expect(prepared.gateway.root).toBeNull();
    expect((await prepared.service.listReleases(PROJECT_REF, DEPLOYMENT_ID)).active_release_id).toBeNull();
  });

  test("rejects an A to B to A stale activation with the old activation generation", async () => {
    const prepared = await fixture();
    const second = await fixture("<!doctype html><title>second</title>");
    await createFixtureRelease(prepared.service, prepared);
    await createFixtureRelease(prepared.service, second);

    await prepared.service.activateRelease(activation(prepared));
    await prepared.service.activateRelease(activation(prepared, {
      releaseId: second.sha256,
      expectedActiveReleaseId: prepared.sha256,
      expectedActivationId: MUTATION_ID,
      mutationId: SECOND_MUTATION_ID,
    }));
    await prepared.service.activateRelease(activation(prepared, {
      expectedActiveReleaseId: second.sha256,
      expectedActivationId: SECOND_MUTATION_ID,
      mutationId: THIRD_MUTATION_ID,
    }));

    await expect(prepared.service.activateRelease(activation(prepared, {
      expectedActiveReleaseId: prepared.sha256,
      expectedActivationId: MUTATION_ID,
      mutationId: "00000000-0000-4000-8000-000000000004",
    }))).rejects.toMatchObject({ code: "FRONTEND_RELEASE_REVISION_CONFLICT" });
    const inventory = await prepared.service.listReleases(PROJECT_REF, DEPLOYMENT_ID);
    expect(inventory.active_release_id).toBe(prepared.sha256);
    expect(inventory.active_activation_id).toBe(THIRD_MUTATION_ID);
  });

  test("advances the activation generation without changing the content-addressed root", async () => {
    const prepared = await fixture();
    await createFixtureRelease(prepared.service, prepared);
    await prepared.service.activateRelease(activation(prepared));
    const firstGenerationRoot = prepared.gateway.root;

    const secondGeneration = await prepared.service.activateRelease(nextGenerationActivation(prepared));
    expect(secondGeneration.activation_id).toBe(SECOND_MUTATION_ID);
    expect(secondGeneration.active_release_id).toBe(prepared.sha256);
    expect(prepared.gateway.root).toBe(firstGenerationRoot);
    const inventory = await prepared.service.listReleases(PROJECT_REF, DEPLOYMENT_ID);
    expect(inventory.active_release_id).toBe(prepared.sha256);
    expect(inventory.active_activation_id).toBe(SECOND_MUTATION_ID);

    await expect(prepared.service.activateRelease(staleFirstGenerationActivation(prepared)))
      .rejects.toMatchObject({ code: "FRONTEND_RELEASE_REVISION_CONFLICT" });
    expect(prepared.mutations.mutations.has(THIRD_MUTATION_ID)).toBe(false);
  });

  for (const interruptedPhase of ["after_prepared", "after_authority", "after_route"] as const) {
    test(`recovers a same-release generation after a crash at ${interruptedPhase}`, async () => {
      let armed = false;
      let interrupted = false;
      const prepared = await fixture(undefined, {
        interruption: (phase) => {
          if (armed && !interrupted && phase === interruptedPhase) {
            interrupted = true;
            throw new Error("simulated process crash");
          }
        },
      });
      await createFixtureRelease(prepared.service, prepared);
      await prepared.service.activateRelease(activation(prepared));
      const firstGenerationRoot = prepared.gateway.root;
      armed = true;

      await expect(prepared.service.activateRelease(nextGenerationActivation(prepared)))
        .rejects.toMatchObject({ code: "FRONTEND_RELEASE_ACTIVATION_RETRYABLE" });
      expect(prepared.mutations.mutations.get(SECOND_MUTATION_ID)?.state.status)
        .toBe("failed_retryable");

      const recovered = await prepared.service.activateRelease(nextGenerationActivation(prepared));
      expect(recovered.activation_id).toBe(SECOND_MUTATION_ID);
      expect(recovered.active_release_id).toBe(prepared.sha256);
      expect(prepared.gateway.root).toBe(firstGenerationRoot);
      expect((await prepared.service.listReleases(PROJECT_REF, DEPLOYMENT_ID)).active_activation_id)
        .toBe(SECOND_MUTATION_ID);
      await expect(prepared.service.activateRelease(staleFirstGenerationActivation(prepared)))
        .rejects.toMatchObject({ code: "FRONTEND_RELEASE_REVISION_CONFLICT" });
    });
  }

  test("restores old authority and records a terminal failure when gateway keeps the old root", async () => {
    const prepared = await fixture();
    await createFixtureRelease(prepared.service, prepared);
    prepared.gateway.failNext = true;
    await expect(prepared.service.activateRelease(activation(prepared))).rejects.toMatchObject({
      code: "FRONTEND_RELEASE_ROUTE_REJECTED",
    });
    expect(prepared.gateway.root).toBeNull();
    expect((await prepared.service.listReleases(PROJECT_REF, DEPLOYMENT_ID)).active_release_id).toBeNull();
    expect(prepared.mutations.mutations.get(MUTATION_ID)?.state).toMatchObject({
      status: "failed_terminal",
      checkpoint: { phase: "authority_applied", release_id: prepared.sha256 },
    });
    const routeFailureStart = prepared.mutations.events.indexOf("route:configure:1") - 1;
    expect(prepared.mutations.events.slice(routeFailureStart)).toEqual([
      "lease:enter:1",
      "route:configure:1",
      "route:read:1",
      "authority:write:1",
      "lease:exit:1",
    ]);
  });

  test("finishes activation when gateway applied the desired root before losing its response", async () => {
    const prepared = await fixture();
    await createFixtureRelease(prepared.service, prepared);
    prepared.gateway.failAfterApply = true;

    expectActivation(await prepared.service.activateRelease(activation(prepared)), prepared);
    expect(prepared.mutations.mutations.get(MUTATION_ID)?.state.status).toBe("succeeded");
    expect(prepared.gateway.root).toContain(prepared.sha256);
  });

  test("records outcome_unknown when the desired gateway root is live but durability is unknown", async () => {
    const prepared = await fixture();
    await createFixtureRelease(prepared.service, prepared);
    prepared.gateway.durabilityUnknownAfterApply = true;

    await expect(prepared.service.activateRelease(activation(prepared))).rejects.toMatchObject({
      code: "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
    });
    expect(prepared.gateway.root).toContain(prepared.sha256);
    expect(prepared.mutations.mutations.get(MUTATION_ID)?.state).toMatchObject({
      status: "outcome_unknown",
      receipt: expect.not.objectContaining({ active_release_id: prepared.sha256 }),
    });
  });

  for (const phase of ["authority_applied", "route_applied"] as const) {
    test(`re-drives ${phase} checkpoint after authority and route drift back to previous state`, async () => {
      let interrupted = false;
      const prepared = await fixture(undefined, {
        interruption: (currentPhase) => {
          if (!interrupted && currentPhase === (phase === "authority_applied" ? "after_authority" : "after_route")) {
            interrupted = true;
            throw new Error("simulated process crash");
          }
        },
      });
      await createFixtureRelease(prepared.service, prepared);
      await expect(prepared.service.activateRelease(activation(prepared))).rejects.toMatchObject({
        code: "FRONTEND_RELEASE_ACTIVATION_RETRYABLE",
      });
      await rm(join(prepared.root, PROJECT_REF, DEPLOYMENT_ID, "active-release.json"));
      prepared.gateway.root = null;

      expectActivation(await prepared.service.activateRelease(activation(prepared)), prepared);
      expect(prepared.mutations.mutations.get(MUTATION_ID)?.state).toMatchObject({
        status: "succeeded",
        checkpoint: { phase: "route_applied" },
      });
    });
  }

  test("terminalizes an unreconcilable recovery drift instead of retrying forever", async () => {
    let interrupted = false;
    const prepared = await fixture(undefined, {
      interruption: (phase) => {
        if (!interrupted && phase === "after_route") {
          interrupted = true;
          throw new Error("simulated process crash");
        }
      },
    });
    await createFixtureRelease(prepared.service, prepared);
    await expect(prepared.service.activateRelease(activation(prepared))).rejects.toMatchObject({
      code: "FRONTEND_RELEASE_ACTIVATION_RETRYABLE",
    });
    prepared.gateway.root = join(prepared.root, "unrelated-live-root");

    await expect(prepared.service.activateRelease(activation(prepared))).rejects.toMatchObject({
      code: "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
    });
    expect(prepared.mutations.mutations.get(MUTATION_ID)?.state.status).toBe("outcome_unknown");
  });

  test("records outcome_unknown without a successful receipt when gateway readback fails", async () => {
    const prepared = await fixture();
    await createFixtureRelease(prepared.service, prepared);
    prepared.gateway.failNext = true;
    prepared.gateway.unreadableAfterFailure = true;

    await expect(prepared.service.activateRelease(activation(prepared))).rejects.toMatchObject({
      code: "FRONTEND_RELEASE_OUTCOME_UNKNOWN",
    });
    expect(prepared.mutations.mutations.get(MUTATION_ID)?.state).toMatchObject({
      status: "outcome_unknown",
      receipt: expect.not.objectContaining({ active_release_id: prepared.sha256 }),
    });
  });

  test("fails inventory closed after immutable artifact tampering", async () => {
    const prepared = await fixture();
    await createFixtureRelease(prepared.service, prepared);
    const buildFile = join(
      prepared.root,
      PROJECT_REF,
      DEPLOYMENT_ID,
      "releases",
      prepared.sha256,
      "build",
      "index.html",
    );
    await chmod(buildFile, 0o644);
    await writeFile(buildFile, "attacker-controlled");
    await expect(prepared.service.listReleases(PROJECT_REF, DEPLOYMENT_ID)).rejects.toBeInstanceOf(FrontendReleaseError);
  });

  test("rejects retained v1 metadata without rewriting authority, journal or artifacts", async () => {
    const prepared = await fixture();
    await createFixtureRelease(prepared.service, prepared);
    await prepared.service.activateRelease(activation(prepared));
    const deploymentRoot = join(prepared.root, PROJECT_REF, DEPLOYMENT_ID);
    const releaseRoot = join(deploymentRoot, "releases", prepared.sha256);
    const metadataPath = join(releaseRoot, "release.json");
    const release = await Bun.file(metadataPath).json() as Record<string, unknown>;
    const { archive_format: _format, ...fields } = release;
    const legacy = `${JSON.stringify({ ...fields, schema: "supacloud.frontend-release.v1" })}\n`;
    await chmod(metadataPath, 0o644);
    await Bun.write(metadataPath, legacy);
    const authorityPath = join(deploymentRoot, "active-release.json");
    const authority = await Bun.file(authorityPath).text();
    const journal = JSON.stringify([...prepared.mutations.mutations]);
    const route = prepared.gateway.root;
    const writes = prepared.gateway.writeCalls;

    await expect(prepared.service.activeReleaseSnapshot(PROJECT_REF, DEPLOYMENT_ID))
      .rejects.toBeInstanceOf(FrontendReleaseError);
    await expect(prepared.service.activateRelease(activation(prepared, {
      mutationId: SECOND_MUTATION_ID,
      expectedActiveReleaseId: prepared.sha256,
      expectedActivationId: MUTATION_ID,
    }))).rejects.toBeInstanceOf(FrontendReleaseError);
    expect(await Bun.file(metadataPath).text()).toBe(legacy);
    expect(await Bun.file(authorityPath).text()).toBe(authority);
    expect(new Uint8Array(await Bun.file(join(releaseRoot, "archive.tar.zst")).arrayBuffer())).toEqual(prepared.archive);
    expect(JSON.stringify([...prepared.mutations.mutations])).toBe(journal);
    expect(prepared.gateway.root).toBe(route);
    expect(prepared.gateway.writeCalls).toBe(writes);
  });

  test("rejects split active authority before inventory, build lookup, or Gateway mutation", async () => {
    const prepared = await fixture();
    await createFixtureRelease(prepared.service, prepared);
    await prepared.service.activateRelease(activation(prepared));
    const authorityPath = join(prepared.root, PROJECT_REF, DEPLOYMENT_ID, "active-release.json");
    const authority = JSON.parse(await readFile(authorityPath, "utf8"));
    authority.activation_id = SECOND_MUTATION_ID;
    await chmod(authorityPath, 0o644);
    await writeFile(authorityPath, `${JSON.stringify(authority)}\n`);
    prepared.gateway.root = null;

    await expect(prepared.service.listReleases(PROJECT_REF, DEPLOYMENT_ID))
      .rejects.toMatchObject({ code: "FRONTEND_RELEASE_AUTHORITY_INVALID" });
    await expect(prepared.service.activeBuildDir(PROJECT_REF, DEPLOYMENT_ID))
      .rejects.toMatchObject({ code: "FRONTEND_RELEASE_AUTHORITY_INVALID" });
    await expect(prepared.service.activateRelease(activation(prepared, {
      mutationId: SECOND_MUTATION_ID,
      expectedActiveReleaseId: prepared.sha256,
      expectedActivationId: MUTATION_ID,
    }))).rejects.toMatchObject({ code: "FRONTEND_RELEASE_AUTHORITY_INVALID" });
    expect(prepared.gateway.root).toBeNull();
    expect(prepared.mutations.mutations.has(SECOND_MUTATION_ID)).toBe(false);
  });

  test("rejects a digest mismatch without creating an inventory entry", async () => {
    const prepared = await fixture();
    await expect(stagedArchive(
      prepared.service,
      prepared.archive,
      "0".repeat(64),
    )).rejects.toMatchObject({ code: "FRONTEND_RELEASE_SHA_MISMATCH" });
    expect((await prepared.service.listReleases(PROJECT_REF, DEPLOYMENT_ID)).releases).toEqual([]);
  });

  test("cleans incomplete upload sessions and keeps concurrent staging isolated", async () => {
    const prepared = await fixture();
    const first = await prepared.service.prepareReleaseUpload(
      PROJECT_REF,
      DEPLOYMENT_ID,
      prepared.archive.byteLength,
    );
    const second = await prepared.service.prepareReleaseUpload(
      PROJECT_REF,
      DEPLOYMENT_ID,
      prepared.archive.byteLength,
    );
    await first.write(prepared.archive.subarray(0, 1));
    await first.abort();
    await second.write(prepared.archive);
    const staged = await second.finish(prepared.sha256);
    expect((await prepared.service.createRelease(PROJECT_REF, DEPLOYMENT_ID, staged)).release_id)
      .toBe(prepared.sha256);
    expect(await readdir(join(
      prepared.root,
      PROJECT_REF,
      DEPLOYMENT_ID,
      "releases",
      ".staging",
    ))).toEqual([]);
  });

  test("rejects a staged archive path replacement and removes only its bound session", async () => {
    const prepared = await fixture();
    const upload = await prepared.service.prepareReleaseUpload(
      PROJECT_REF,
      DEPLOYMENT_ID,
      prepared.archive.byteLength,
    );
    await upload.write(prepared.archive);
    const staged = await upload.finish(prepared.sha256);
    const stagingRoot = join(prepared.root, PROJECT_REF, DEPLOYMENT_ID, "releases", ".staging");
    const [sessionName] = await readdir(stagingRoot);
    if (!sessionName) throw new Error("Missing staged archive session");
    const archivePath = join(stagingRoot, sessionName, "archive.tar.zst");
    await rename(archivePath, `${archivePath}.moved`);
    await writeFile(archivePath, "attacker-controlled");

    await expect(prepared.service.createRelease(PROJECT_REF, DEPLOYMENT_ID, staged))
      .rejects.toMatchObject({ code: "FRONTEND_RELEASE_STORAGE_UNTRUSTED" });
    expect(await readdir(stagingRoot)).toEqual([]);
    expect((await prepared.service.listReleases(PROJECT_REF, DEPLOYMENT_ID)).releases).toEqual([]);
  });

  for (const interruptedPhase of ["after_prepared", "after_authority", "after_route"] as const) {
    test(`recovers the exact terminal state after a crash at ${interruptedPhase}`, async () => {
      let interrupted = false;
      const prepared = await fixture(undefined, {
        interruption: (phase) => {
          if (!interrupted && phase === interruptedPhase) {
            interrupted = true;
            throw new Error("simulated process crash");
          }
        },
      });
      await createFixtureRelease(prepared.service, prepared);
      await expect(prepared.service.activateRelease(activation(prepared))).rejects.toMatchObject({
        code: "FRONTEND_RELEASE_ACTIVATION_RETRYABLE",
      });
      expect(prepared.mutations.mutations.get(MUTATION_ID)?.state.status).toBe("failed_retryable");

      const recovered = await prepared.service.activateRelease(activation(prepared));
      expectActivation(recovered, prepared);
      expect(prepared.mutations.mutations.get(MUTATION_ID)?.state.status).toBe("succeeded");
      expect((await prepared.service.listReleases(PROJECT_REF, DEPLOYMENT_ID)).active_release_id)
        .toBe(prepared.sha256);
      expect(prepared.gateway.root).toBe(join(
        prepared.root,
        PROJECT_REF,
        DEPLOYMENT_ID,
        "releases",
        prepared.sha256,
        "build",
      ));
    });
  }

  test.skipIf(process.platform !== "linux")(
    "concurrent service instances converge on the same content-addressed release",
    async () => {
    const prepared = await fixture();
    const second = new FrontendReleaseService({
      baseDir: prepared.root,
      gateway: prepared.gateway as never,
      mutations: prepared.mutations,
      deploymentLock: async (_projectRef, _deploymentId, operation) => operation(),
      now: () => new Date(FIXED_TIME),
    });
    const [left, right] = await Promise.all([
      createFixtureRelease(prepared.service, prepared),
      createFixtureRelease(second, prepared),
    ]);
    expect(left).toEqual(right);
    expect((await prepared.service.listReleases(PROJECT_REF, DEPLOYMENT_ID)).releases).toHaveLength(1);
    },
  );

  test.skipIf(process.platform !== "linux")(
    "fails closed when an ancestor is replaced before immutable publish",
    async () => {
    let movedRoot = "";
    const prepared = await fixture(undefined, {
      beforePublish: async () => {
        movedRoot = `${prepared.root}-moved`;
        roots.add(movedRoot);
        await rename(prepared.root, movedRoot);
        await mkdir(prepared.root, { mode: 0o700 });
      },
    });
    await expect(createFixtureRelease(prepared.service, prepared))
      .rejects.toMatchObject({ code: "FRONTEND_RELEASE_STORAGE_UNTRUSTED" });
    await expect(readdir(join(
      prepared.root,
      PROJECT_REF,
      DEPLOYMENT_ID,
      "releases",
    ))).rejects.toMatchObject({ code: "ENOENT" });
    },
  );

  test("Slice 3 incremental blob upload negotiates missing blobs, resumes interrupted sessions, preserves active release until CAS, and GCs only unreferenced blobs", async () => {
    const prepared = await fixture();
    const encode = (text: string) => new TextEncoder().encode(text);
    const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

    const v1Index = encode("<!doctype html><title>v1</title>");
    const sharedJs = encode("console.log('shared bundle');");
    const sharedCss = encode("body{margin:0}");
    const v1Manifest = [
      { path: "index.html", sha256: digest(v1Index), size: v1Index.byteLength },
      { path: "assets/app.js", sha256: digest(sharedJs), size: sharedJs.byteLength },
      { path: "assets/app.css", sha256: digest(sharedCss), size: sharedCss.byteLength },
    ];

    const initialPlan = await prepared.service.planBlobRelease(PROJECT_REF, DEPLOYMENT_ID, v1Manifest);
    expect(initialPlan.existing_release_id).toBeNull();
    expect(initialPlan.missing_blobs).toHaveLength(3);

    const uploadBlob = async (bytes: Uint8Array) => {
      const sha = digest(bytes);
      const session = await prepared.service.prepareBlobUpload(PROJECT_REF, DEPLOYMENT_ID, sha, bytes.byteLength);
      try {
        await session.write(bytes);
        const staged = await session.finish(sha);
        return await prepared.service.commitBlobUpload(PROJECT_REF, DEPLOYMENT_ID, staged);
      } finally {
        await session.abort();
      }
    };

    // Upload 1st blob, then simulate an interrupted upload on the 2nd blob
    expect((await uploadBlob(v1Index)).created).toBe(true);
    const interruptedSha = digest(sharedJs);
    const interruptedSession = await prepared.service.prepareBlobUpload(
      PROJECT_REF,
      DEPLOYMENT_ID,
      interruptedSha,
      sharedJs.byteLength,
    );
    await interruptedSession.write(sharedJs.subarray(0, 5));
    // GC must reject while an upload session is open
    await expect(prepared.service.gcUnreferencedBlobs(PROJECT_REF, DEPLOYMENT_ID))
      .rejects.toMatchObject({ code: "FRONTEND_RELEASE_BLOB_UPLOAD_ACTIVE", statusCode: 409 });
    await interruptedSession.abort();

    // Resume: plan skips already-uploaded v1Index and asks only for the remaining 2 blobs
    const resumedPlan = await prepared.service.planBlobRelease(PROJECT_REF, DEPLOYMENT_ID, v1Manifest);
    expect(resumedPlan.missing_blobs.map((blob) => blob.sha256).sort()).toEqual([
      digest(sharedJs),
      digest(sharedCss),
    ].sort());

    await uploadBlob(sharedJs);
    await uploadBlob(sharedCss);

    const v1Release = await prepared.service.assembleReleaseFromBlobs(PROJECT_REF, DEPLOYMENT_ID, v1Manifest);
    expect(v1Release.file_count).toBe(3);
    expect(await prepared.service.activeReleaseId(PROJECT_REF, DEPLOYMENT_ID)).toBeNull();

    await prepared.service.activateRelease(activation(prepared, { releaseId: v1Release.release_id }));
    expect(await prepared.service.activeReleaseId(PROJECT_REF, DEPLOYMENT_ID)).toBe(v1Release.release_id);

    // Changing 1 file (index.html) reports only that 1 missing blob
    const v2Index = encode("<!doctype html><title>v2</title>");
    const v2Manifest = [
      { path: "index.html", sha256: digest(v2Index), size: v2Index.byteLength },
      { path: "assets/app.js", sha256: digest(sharedJs), size: sharedJs.byteLength },
      { path: "assets/app.css", sha256: digest(sharedCss), size: sharedCss.byteLength },
    ];
    const v2Plan = await prepared.service.planBlobRelease(PROJECT_REF, DEPLOYMENT_ID, v2Manifest);
    expect(v2Plan.missing_blobs).toEqual([{ sha256: digest(v2Index), size: v2Index.byteLength }]);

    await uploadBlob(v2Index);
    const v2Release = await prepared.service.assembleReleaseFromBlobs(PROJECT_REF, DEPLOYMENT_ID, v2Manifest);
    expect(v2Release.release_id).not.toBe(v1Release.release_id);
    // Active release stays v1 until CAS activation
    expect(await prepared.service.activeReleaseId(PROJECT_REF, DEPLOYMENT_ID)).toBe(v1Release.release_id);

    // Re-planning an already-assembled tree returns existing_release_id with 0 missing blobs
    const duplicatePlan = await prepared.service.planBlobRelease(PROJECT_REF, DEPLOYMENT_ID, v2Manifest);
    expect(duplicatePlan.existing_release_id).toBe(v2Release.release_id);
    expect(duplicatePlan.missing_blobs).toEqual([]);

    // Upload an orphan blob unreferenced by any retained release and verify GC collects ONLY the orphan
    const orphanBytes = encode("unreferenced orphan asset");
    await uploadBlob(orphanBytes);
    const gcReceipt = await prepared.service.gcUnreferencedBlobs(PROJECT_REF, DEPLOYMENT_ID);
    expect(gcReceipt).toMatchObject({
      retained_blobs: 4,
      deleted_blobs: 1,
      freed_bytes: orphanBytes.byteLength,
    });
  });

  test("detects active blob uploads from another management API instance", async () => {
    const prepared = await fixture();
    const other = new FrontendReleaseService({
      baseDir: prepared.root,
      gateway: prepared.gateway,
      mutations: prepared.mutations,
      deploymentLock: async (_projectRef, _deploymentId, operation) => operation(),
      now: () => new Date(FIXED_TIME),
    });
    const bytes = new TextEncoder().encode("cross-instance blob");
    const sha = createHash("sha256").update(bytes).digest("hex");
    const session = await other.prepareBlobUpload(
      PROJECT_REF,
      DEPLOYMENT_ID,
      sha,
      bytes.byteLength,
    );
    try {
      await session.write(bytes);
      await expect(prepared.service.gcUnreferencedBlobs(PROJECT_REF, DEPLOYMENT_ID))
        .rejects.toMatchObject({ code: "FRONTEND_RELEASE_BLOB_UPLOAD_ACTIVE", statusCode: 409 });
      await expect(prepared.service.pruneReleases(PROJECT_REF, DEPLOYMENT_ID, {
        keep: 1,
        dryRun: true,
      })).rejects.toMatchObject({ code: "FRONTEND_RELEASE_BLOB_UPLOAD_ACTIVE", statusCode: 409 });

      const stagingRoot = join(
        prepared.root, PROJECT_REF, DEPLOYMENT_ID, "blobs", ".staging",
      );
      const [stagingName] = await readdir(stagingRoot);
      if (!stagingName) throw new Error("Missing blob staging session");
      const expired = new Date(Date.now() - 10 * 60_000);
      await utimes(join(stagingRoot, stagingName, "upload-lease.json"), expired, expired);
      const gc = await prepared.service.gcUnreferencedBlobs(PROJECT_REF, DEPLOYMENT_ID);
      expect(gc.deleted_blobs).toBe(0);
    } finally {
      await session.abort();
    }
    expect(await readdir(join(
      prepared.root, PROJECT_REF, DEPLOYMENT_ID, "blobs", ".staging",
    ))).toEqual([]);
  });

  test("blob planning scans release metadata and fully verifies only the active or matched release", async () => {
    const prepared = await fixture("<!doctype html><title>first</title>");
    const first = await createFixtureRelease(prepared.service, prepared);
    const secondArchive = await createFrontendTarZstd(new Map([[
      "index.html",
      new TextEncoder().encode("<!doctype html><title>second</title>"),
    ]]));
    const secondSha = createHash("sha256").update(secondArchive).digest("hex");
    const second = await prepared.service.createRelease(
      PROJECT_REF,
      DEPLOYMENT_ID,
      await stagedArchive(prepared.service, secondArchive, secondSha),
    );
    expect(second.release_id).not.toBe(first.release_id);
    await prepared.service.activateRelease(activation(prepared, { releaseId: second.release_id }));

    const firstBuildFile = join(
      prepared.root,
      PROJECT_REF,
      DEPLOYMENT_ID,
      "releases",
      first.release_id,
      "build",
      "index.html",
    );
    await chmod(firstBuildFile, 0o644);
    await writeFile(firstBuildFile, "attacker-controlled");

    const thirdBytes = new TextEncoder().encode("<!doctype html><title>third</title>");
    const thirdManifest = [{
      path: "index.html",
      sha256: createHash("sha256").update(thirdBytes).digest("hex"),
      size: thirdBytes.byteLength,
    }];
    const planned = await prepared.service.planBlobRelease(PROJECT_REF, DEPLOYMENT_ID, thirdManifest);
    expect(planned.existing_release_id).toBeNull();
    expect(planned.missing_blobs).toEqual([{
      sha256: thirdManifest[0]!.sha256,
      size: thirdBytes.byteLength,
    }]);
    // 历史损坏仍必须由需要完整校验的读取和 GC 路径 fail closed。
    await expect(prepared.service.listReleases(PROJECT_REF, DEPLOYMENT_ID))
      .rejects.toMatchObject({ code: "FRONTEND_RELEASE_STORAGE_INVALID", statusCode: 500 });
    await expect(prepared.service.gcUnreferencedBlobs(PROJECT_REF, DEPLOYMENT_ID))
      .rejects.toMatchObject({ code: "FRONTEND_RELEASE_STORAGE_INVALID", statusCode: 500 });

    const activeBuildFile = join(
      prepared.root,
      PROJECT_REF,
      DEPLOYMENT_ID,
      "releases",
      second.release_id,
      "build",
      "index.html",
    );
    await chmod(activeBuildFile, 0o644);
    await writeFile(activeBuildFile, "attacker-controlled");
    await expect(prepared.service.planBlobRelease(PROJECT_REF, DEPLOYMENT_ID, thirdManifest))
      .rejects.toMatchObject({ code: "FRONTEND_RELEASE_STORAGE_INVALID", statusCode: 500 });
  });

  test("prunes only releases beyond retention and protects active and rollback targets", async () => {
    const times = [
      "2026-08-10T00:00:00.000Z",
      "2026-08-11T00:00:00.000Z",
      "2026-08-12T00:00:00.000Z",
      "2026-08-13T00:00:00.000Z",
      "2026-08-14T00:00:00.000Z",
    ];
    let timeIndex = 0;
    const prepared = await fixture("<!doctype html><title>seed</title>", {
      now: () => new Date(times[Math.min(timeIndex, times.length - 1)] ?? FIXED_TIME),
    });
    const created = [];
    for (const time of times) {
      const archive = await createFrontendTarZstd(new Map([
        ["index.html", new TextEncoder().encode(`<!doctype html><title>${time}</title>`)],
      ]));
      const sha = createHash("sha256").update(archive).digest("hex");
      created.push(await prepared.service.createRelease(
        PROJECT_REF,
        DEPLOYMENT_ID,
        await stagedArchive(prepared.service, archive, sha),
      ));
      timeIndex += 1;
    }
    const [first, second, third, fourth, fifth] = created;
    if (!first || !second || !third || !fourth || !fifth) throw new Error("Expected five releases");
    const releaseDir = (releaseId: string) => join(
      prepared.root, PROJECT_REF, DEPLOYMENT_ID, "releases", releaseId,
    );

    await prepared.service.activateRelease(activation(prepared, {
      releaseId: third.release_id,
      mutationId: MUTATION_ID,
    }));
    await prepared.service.activateRelease(activation(prepared, {
      releaseId: fourth.release_id,
      expectedActiveReleaseId: third.release_id,
      expectedActivationId: MUTATION_ID,
      mutationId: SECOND_MUTATION_ID,
    }));

    const dryRun = await prepared.service.pruneReleases(PROJECT_REF, DEPLOYMENT_ID, {
      keep: 2,
      dryRun: true,
    });
    expect(dryRun).toMatchObject({
      schema: "supacloud.frontend-release-prune.v1",
      dry_run: true,
      keep: 2,
      active_release_id: fourth.release_id,
      pruned_count: 0,
      blob_gc: null,
      freed_bytes: 0,
    });
    expect([...dryRun.protected_release_ids].sort()).toEqual(
      [third.release_id, fourth.release_id].sort(),
    );
    expect([...dryRun.retained_release_ids].sort()).toEqual(
      [third.release_id, fourth.release_id, fifth.release_id].sort(),
    );
    expect([...dryRun.candidate_release_ids].sort()).toEqual(
      [first.release_id, second.release_id].sort(),
    );
    expect(dryRun.reclaimable_bytes).toBeGreaterThan(0);
    await expect(stat(releaseDir(first.release_id))).resolves.toBeDefined();
    await expect(stat(releaseDir(second.release_id))).resolves.toBeDefined();

    const applied = await prepared.service.pruneReleases(PROJECT_REF, DEPLOYMENT_ID, {
      keep: 2,
      dryRun: false,
    });
    expect(applied).toMatchObject({
      dry_run: false,
      pruned_count: 2,
      reclaimable_bytes: dryRun.reclaimable_bytes,
      freed_bytes: dryRun.reclaimable_bytes,
      blob_gc: {
        schema: "supacloud.frontend-blob-gc.v1",
        project_ref: PROJECT_REF,
        deployment_id: DEPLOYMENT_ID,
      },
    });
    expect([...applied.pruned_release_ids].sort()).toEqual(
      [first.release_id, second.release_id].sort(),
    );
    await expect(stat(releaseDir(first.release_id))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(releaseDir(second.release_id))).rejects.toMatchObject({ code: "ENOENT" });
    for (const releaseId of [third.release_id, fourth.release_id, fifth.release_id]) {
      await expect(stat(releaseDir(releaseId))).resolves.toBeDefined();
    }
    const inventory = await prepared.service.listReleases(PROJECT_REF, DEPLOYMENT_ID, { limit: 100 });
    expect(inventory.releases.map((record) => record.release_id).sort()).toEqual(
      [third.release_id, fourth.release_id, fifth.release_id].sort(),
    );
    expect(inventory.active_release_id).toBe(fourth.release_id);
    const snapshot = await prepared.service.rollbackSnapshot(PROJECT_REF, DEPLOYMENT_ID);
    expect(snapshot.previous_release?.release_id).toBe(third.release_id);
    expect(await readdir(join(
      prepared.root, PROJECT_REF, DEPLOYMENT_ID, "releases", ".staging",
    ))).toEqual([]);
  });

  test("fails retention closed when the previous rollback target is missing or mismatched", async () => {
    for (const corruption of ["missing", "mismatch"] as const) {
      const prepared = await fixture("<!doctype html><title>seed</title>");
      const first = await createReleaseWithContent(
        prepared.service,
        "<!doctype html><title>first</title>",
      );
      const second = await createReleaseWithContent(
        prepared.service,
        "<!doctype html><title>second</title>",
      );
      await prepared.service.activateRelease(activation(prepared, {
        releaseId: first.release_id,
        mutationId: MUTATION_ID,
      }));
      await prepared.service.activateRelease(activation(prepared, {
        releaseId: second.release_id,
        expectedActiveReleaseId: first.release_id,
        expectedActivationId: MUTATION_ID,
        mutationId: SECOND_MUTATION_ID,
      }));
      const firstDir = join(
        prepared.root, PROJECT_REF, DEPLOYMENT_ID, "releases", first.release_id,
      );
      if (corruption === "missing") {
        await chmod(firstDir, 0o700);
        await rename(firstDir, join(prepared.root, `moved-${first.release_id}`));
      } else {
        const metadataPath = join(firstDir, "release.json");
        const metadata = await Bun.file(metadataPath).json() as Record<string, unknown>;
        await chmod(metadataPath, 0o644);
        await writeFile(metadataPath, JSON.stringify({ ...metadata, tree_sha256: "d".repeat(64) }));
      }
      await expect(prepared.service.pruneReleases(PROJECT_REF, DEPLOYMENT_ID, {
        keep: 1,
        dryRun: true,
      })).rejects.toMatchObject({ code: "FRONTEND_RELEASE_AUTHORITY_INVALID", statusCode: 500 });
      await expect(stat(join(
        prepared.root, PROJECT_REF, DEPLOYMENT_ID, "releases", second.release_id,
      ))).resolves.toBeDefined();
    }
  });

  test("verifies retained releases before deleting any prune candidate", async () => {
    const times = [
      "2026-08-10T00:00:00.000Z",
      "2026-08-11T00:00:00.000Z",
      "2026-08-12T00:00:00.000Z",
    ];
    let slot = 0;
    const prepared = await fixture("<!doctype html><title>seed</title>", {
      now: () => new Date(times[slot] ?? FIXED_TIME),
    });
    const first = await createReleaseWithContent(
      prepared.service,
      "<!doctype html><title>first</title>",
    );
    slot = 1;
    const second = await createReleaseWithContent(
      prepared.service,
      "<!doctype html><title>second</title>",
    );
    slot = 2;
    const third = await createReleaseWithContent(
      prepared.service,
      "<!doctype html><title>third</title>",
    );
    await prepared.service.activateRelease(activation(prepared, {
      releaseId: third.release_id,
      mutationId: MUTATION_ID,
    }));
    const secondBuildFile = join(
      prepared.root, PROJECT_REF, DEPLOYMENT_ID, "releases", second.release_id, "build", "index.html",
    );
    await chmod(secondBuildFile, 0o644);
    await writeFile(secondBuildFile, "attacker-controlled");

    await expect(prepared.service.pruneReleases(PROJECT_REF, DEPLOYMENT_ID, {
      keep: 2,
      dryRun: false,
    })).rejects.toMatchObject({ code: "FRONTEND_RELEASE_STORAGE_INVALID", statusCode: 500 });
    await expect(stat(join(
      prepared.root, PROJECT_REF, DEPLOYMENT_ID, "releases", first.release_id,
    ))).resolves.toBeDefined();
    expect(await readdir(join(
      prepared.root, PROJECT_REF, DEPLOYMENT_ID, "releases", ".staging",
    ))).toEqual([]);
  });

  test("rejects invalid frontend release retention requests", async () => {
    const prepared = await fixture();
    for (const keep of [0, 1_001]) {
      await expect(prepared.service.pruneReleases(PROJECT_REF, DEPLOYMENT_ID, {
        keep,
        dryRun: true,
      })).rejects.toMatchObject({ code: "FRONTEND_RELEASE_RETENTION_INVALID", statusCode: 400 });
    }
    const upload = await prepared.service.prepareBlobUpload(
      PROJECT_REF,
      DEPLOYMENT_ID,
      "c".repeat(64),
      1,
    );
    try {
      await expect(prepared.service.pruneReleases(PROJECT_REF, DEPLOYMENT_ID, {
        keep: 1,
        dryRun: true,
      })).rejects.toMatchObject({ code: "FRONTEND_RELEASE_BLOB_UPLOAD_ACTIVE", statusCode: 409 });
    } finally {
      await upload.abort();
    }

    const unresolved = await fixture("<!doctype html><title>unresolved</title>", {
      interruption: (phase) => {
        if (phase === "after_prepared") throw new Error("simulated process crash");
      },
    });
    await createFixtureRelease(unresolved.service, unresolved);
    await expect(unresolved.service.activateRelease(activation(unresolved)))
      .rejects.toMatchObject({ code: "FRONTEND_RELEASE_ACTIVATION_RETRYABLE" });
    await expect(unresolved.service.pruneReleases(PROJECT_REF, DEPLOYMENT_ID, {
      keep: 1,
      dryRun: true,
    })).rejects.toMatchObject({ code: "FRONTEND_RELEASE_BUSY", statusCode: 409 });
  });

});

test("rejects invalid Slice 3 manifests before touching platform storage", async () => {
  const prepared = await fixture();
  await expect(prepared.service.planBlobRelease(PROJECT_REF, DEPLOYMENT_ID, [
    { path: "assets/app.js", sha256: "a".repeat(64), size: 10 },
  ])).rejects.toMatchObject({ code: "FRONTEND_RELEASE_MANIFEST_INVALID", statusCode: 400 });

  await expect(prepared.service.planBlobRelease(PROJECT_REF, DEPLOYMENT_ID, [
    { path: "../index.html", sha256: "a".repeat(64), size: 10 },
  ])).rejects.toMatchObject({ code: "FRONTEND_RELEASE_MANIFEST_INVALID", statusCode: 400 });
});

test.skipIf(process.platform === "linux")(
  "rejects immutable release writes before publish on unsupported platforms",
  async () => {
    const prepared = await fixture();
    await expect(createFixtureRelease(prepared.service, prepared))
      .rejects.toMatchObject({ code: "FRONTEND_RELEASE_STORAGE_PLATFORM_UNSUPPORTED" });
    expect(prepared.mutations.mutations).toHaveLength(0);
    await expect(prepared.service.activateRelease(activation(prepared))).rejects.toMatchObject({
      code: "FRONTEND_RELEASE_STORAGE_PLATFORM_UNSUPPORTED",
    });
    expect(prepared.mutations.mutations).toHaveLength(0);
    expect(prepared.gateway.root).toBeNull();
    expect(await readdir(join(prepared.root, PROJECT_REF, DEPLOYMENT_ID))).toEqual(["deployment.json"]);
  },
);
