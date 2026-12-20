import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  configureFrontendReleaseRecoveryPortForTests,
  recoverFrontendReleasesBeforeServe,
  stopFrontendReleaseRecoveryWorker,
} from "../../src/workers/frontend-release-recovery.worker";

const batchCounts: number[] = [];
let unresolved = false;
const recoverBatch = mock(async () => batchCounts.shift() ?? 0);
const hasUnresolved = mock(async () => unresolved);

const indexSource = readFileSync(new URL("../../src/index.ts", import.meta.url), "utf8");
const workerSource = readFileSync(
  new URL("../../src/workers/frontend-release-recovery.worker.ts", import.meta.url),
  "utf8",
);
const selfHostCompose = readFileSync(
  new URL("../../../../docker/self-host/docker-compose.yml", import.meta.url),
  "utf8",
);

describe("frontend release startup recovery via supacloud-opsd RPC", () => {
  beforeEach(() => {
    batchCounts.length = 0;
    unresolved = false;
    recoverBatch.mockReset();
    recoverBatch.mockImplementation(async () => batchCounts.shift() ?? 0);
    hasUnresolved.mockReset();
    hasUnresolved.mockImplementation(async () => unresolved);
    configureFrontendReleaseRecoveryPortForTests({
      platformSupported: () => true,
      recoverBatch,
      hasUnresolved,
    });
  });

  afterEach(() => {
    stopFrontendReleaseRecoveryWorker();
    configureFrontendReleaseRecoveryPortForTests(null);
  });

  test("settles activation recovery before gateway reconciliation and HTTP listen", () => {
    const durableGateIndex = indexSource.indexOf("await waitForGatewayBeforeServe()");
    const strictHydrateIndex = indexSource.indexOf(
      "rustOpsdService.waitForGatewayReady",
      indexSource.indexOf("async function waitForGatewayBeforeServe"),
    );
    const recoveryIndex = indexSource.indexOf("await recoverFrontendReleasesBeforeServe()");
    const gatewayIndex = indexSource.indexOf("await reconcileGatewayBeforeServe()", recoveryIndex);
    const serveIndex = indexSource.indexOf("Bun.serve({");

    expect(durableGateIndex).toBeGreaterThan(-1);
    expect(strictHydrateIndex).toBeGreaterThan(-1);
    expect(recoveryIndex).toBeGreaterThan(durableGateIndex);
    expect(recoveryIndex).toBeGreaterThan(-1);
    expect(gatewayIndex).toBeGreaterThan(recoveryIndex);
    expect(serveIndex).toBeGreaterThan(gatewayIndex);
  });

  test("propagates recovery failures and refuses every unresolved activation", () => {
    const startupStart = workerSource.indexOf("export async function recoverFrontendReleasesBeforeServe");
    const startupEnd = workerSource.indexOf("export function startFrontendReleaseRecoveryWorker", startupStart);
    const startupSource = workerSource.slice(startupStart, startupEnd);

    expect(startupSource).toContain("await serializedRecoveryBatch()");
    expect(startupSource).toContain("await hasUnresolvedFrontendReleaseActivations()");
    expect(startupSource).toContain("throw new Error");
    expect(startupSource).not.toContain("catch (");
  });

  test("keeps later recovery on an interval without an unawaited initial sweep", () => {
    const workerStart = workerSource.indexOf("export function startFrontendReleaseRecoveryWorker");
    const workerEnd = workerSource.indexOf("export function stopFrontendReleaseRecoveryWorker", workerStart);
    const startSource = workerSource.slice(workerStart, workerEnd);

    expect(startSource).toContain("setInterval");
    expect(startSource).not.toContain("void recoverAvailableBatch()");
    expect(startSource).not.toContain("void serializedRecoveryBatch()");
  });

  test("starts the Pingap Edge Gateway Admin API independently from Management", () => {
    const gwStart = selfHostCompose.indexOf("\n  edge-gateway:\n");
    const gwSource = selfHostCompose.slice(gwStart, selfHostCompose.indexOf("\nvolumes:\n", gwStart));

    expect(gwStart).toBeGreaterThan(-1);
    expect(gwSource).not.toContain("depends_on:");
    expect(gwSource).toContain("127.0.0.1:2019/health");
    expect(gwSource).not.toContain("edge-runtime:");
    expect(gwSource).not.toContain("condition: service_healthy");
  });

  test("drains every full recovery batch via supacloud-opsd before accepting a settled state", async () => {
    batchCounts.push(16, 0);

    await recoverFrontendReleasesBeforeServe();

    expect(recoverBatch).toHaveBeenCalledTimes(2);
    expect(hasUnresolved).toHaveBeenCalledTimes(1);
  });

  test("propagates an opsd recovery failure without reading it as settled", async () => {
    recoverBatch.mockRejectedValueOnce(new Error("route recovery failed"));

    await expect(recoverFrontendReleasesBeforeServe()).rejects.toThrow("route recovery failed");
    expect(hasUnresolved).not.toHaveBeenCalled();
  });

  test("fails closed while a fresh lease or unknown outcome remains unresolved", async () => {
    batchCounts.push(0);
    unresolved = true;

    await expect(recoverFrontendReleasesBeforeServe()).rejects.toThrow("remains unresolved");
  });
});
