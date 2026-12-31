import { describe, expect, test } from "bun:test";
import type { SQL } from "bun";
import {
  AdmissionError,
  boundedQueueName,
  createApprovalSlaSweeper,
  createMemoryOutboxRelayStore,
  createNativeAdaptivePoller,
  createNativePgmqWakeup,
  createOutboxRelayEngine,
  evaluateNativeBoundedAdmission,
  evaluateNativePollInterval,
  nativeSupervisorFromEnvironment,
  normalizeAccounting,
  validateUnixSocketPath,
  normalizeJobPolicy,
  pgmqWakeupChannel,
  regionalPgmqQueueName,
  retryDelaySeconds,
  stableJobKey,
  submitBoundedTaskWithSupervisor,
  type AccountingRequest,
  type NativeFetchFn,
  type NativeSupervisorClientConfig,
  type SupacloudOutboxEventRow,
  type WorkerApprovalWorkflowDefinition,
} from "./index.js";

const VALID_TOKEN = "s".repeat(32);
const HTTP_SCHEME = "http";
const LOOPBACK_ENDPOINT = `${HTTP_SCHEME}://127.0.0.1:9114`;
const NON_LOOPBACK_ENDPOINT = `${HTTP_SCHEME}://10.0.0.8:9114`;

function isObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}

/**
 * In-process wire harness mirroring `crates/worker-supervisor` `/v1/*` JSON contracts
 * so unit tests run deterministically without binding loopback TCP sockets.
 */
function createInProcessSupervisorHarness() {
  const pollerSlots = new Map<
    string,
    {
      intervalMs: number;
      emptyPolls: number;
      wakeups: number;
      lastJobKey: string | null;
    }
  >();
  const admissionGroups = new Map<
    string,
    {
      maxGroup: number;
      outstanding: number;
      ops: Map<string, { fingerprint: string; released: boolean }>;
    }
  >();
  const callLog: string[] = [];
  let forceOffline = false;

  const fetchImpl: NativeFetchFn = async (input, init) => {
    if (forceOffline) {
      throw new Error("ECONNREFUSED");
    }
    const url = new URL(
      typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
    );
    callLog.push(`${init?.method ?? "GET"} ${url.pathname}`);

    const headers = new Headers(init?.headers);
    if (headers.get("authorization") !== `Bearer ${VALID_TOKEN}`) {
      return Response.json({ error: "Unauthorized", code: "UNAUTHORIZED" }, { status: 401 });
    }

    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    const body: unknown = JSON.parse(rawBody);
    if (!isObj(body)) {
      return Response.json({ error: "BAD_REQUEST", code: "BAD_REQUEST" }, { status: 400 });
    }

    if (url.pathname === "/v1/accounting/normalize") {
      const records = Array.isArray(body["records"]) ? body["records"] : [];
      const normalized = records.map((rec: unknown) => {
        if (!isObj(rec) || typeof rec["recordedAt"] !== "string") {
          throw new Error("invalid record");
        }
        return {
          ...rec,
          recordedAt: new Date(rec["recordedAt"]).toISOString().replace(".000Z", "Z"),
        };
      });
      return Response.json({
        ...body,
        records: normalized,
      });
    }

    if (url.pathname === "/v1/wakeup/channel") {
      const queueName = String(body["queueName"] ?? "");
      return Response.json({
        queueName,
        channel: pgmqWakeupChannel(queueName),
      });
    }

    if (url.pathname === "/v1/wakeup/signal") {
      const projectRef = String(body["projectRef"] ?? "");
      const queueName = String(body["queueName"] ?? "");
      const jobKey = typeof body["jobKey"] === "string" ? body["jobKey"] : null;
      const preferredRegion =
        typeof body["preferredRegion"] === "string" ? body["preferredRegion"].toLowerCase() : null;
      const channel = pgmqWakeupChannel(queueName);
      const slotKey = `${projectRef}:${queueName}`;
      const existing = pollerSlots.get(slotKey) ?? {
        intervalMs: 25,
        emptyPolls: 0,
        wakeups: 0,
        lastJobKey: null,
      };
      existing.wakeups += 1;
      if (jobKey !== null) existing.lastJobKey = jobKey;
      pollerSlots.set(slotKey, existing);
      return Response.json({
        projectRef,
        queueName,
        channel,
        payload: jobKey ?? "",
        pendingWakeups: existing.wakeups,
        ...(preferredRegion !== null ? { preferredRegion, meshPeersWoken: 1 } : {}),
      });
    }

    if (url.pathname === "/v1/polling/evaluate") {
      const projectRef = String(body["projectRef"] ?? "");
      const queueName = String(body["queueName"] ?? "");
      const pol = isObj(body["policy"]) ? body["policy"] : {};
      const min = typeof pol["minIntervalMs"] === "number" ? pol["minIntervalMs"] : 25;
      const max = typeof pol["maxIntervalMs"] === "number" ? pol["maxIntervalMs"] : 1000;
      const factor = typeof pol["idleBackoffFactor"] === "number" ? pol["idleBackoffFactor"] : 1.5;
      const deferMs =
        typeof pol["regionAffinityDeferMs"] === "number" ? pol["regionAffinityDeferMs"] : 300;
      const msgCount = typeof body["messageCount"] === "number" ? body["messageCount"] : undefined;
      const preferredRegion =
        typeof body["preferredRegion"] === "string" ? body["preferredRegion"].toLowerCase() : null;
      const workerRegion =
        typeof body["workerRegion"] === "string" ? body["workerRegion"].toLowerCase() : null;

      const slotKey = `${projectRef}:${queueName}`;
      const slot = pollerSlots.get(slotKey) ?? {
        intervalMs: min,
        emptyPolls: 0,
        wakeups: 0,
        lastJobKey: null,
      };

      if (msgCount !== undefined) {
        if (msgCount > 0) {
          slot.intervalMs = min;
          slot.emptyPolls = 0;
        } else {
          slot.intervalMs = Math.min(max, Math.max(min, Math.ceil(slot.intervalMs * factor)));
          slot.emptyPolls += 1;
        }
      }

      const drained = slot.wakeups;
      const lastJobKey = slot.lastJobKey;
      const immediateRewake = drained > 0;
      if (immediateRewake) {
        slot.wakeups = 0;
        slot.lastJobKey = null;
        slot.intervalMs = min;
        slot.emptyPolls = 0;
      }
      pollerSlots.set(slotKey, slot);

      const deferred =
        !immediateRewake &&
        Boolean(preferredRegion && workerRegion && preferredRegion !== "local" && preferredRegion !== workerRegion) &&
        deferMs > 0 &&
        (msgCount ?? 0) === 0;
      const recommendedSleepMs = immediateRewake
        ? 0
        : deferred
          ? Math.max(slot.intervalMs, Math.min(max, Math.max(min, deferMs)))
          : slot.intervalMs;

      return Response.json({
        projectRef,
        queueName,
        wakeupChannel: pgmqWakeupChannel(queueName),
        currentIntervalMs: slot.intervalMs,
        recommendedSleepMs,
        immediateRewake,
        coalescedWakeupsDrained: drained,
        consecutiveEmptyPolls: slot.emptyPolls,
        lastWakeupJobKey: lastJobKey,
        ...(preferredRegion !== null ? { preferredRegion } : {}),
        ...(workerRegion !== null ? { workerRegion } : {}),
        ...(deferred ? { regionAffinityDeferred: true } : {}),
      });
    }

    if (url.pathname === "/v1/admission/evaluate") {
      const payloadBytes = typeof body["payloadBytes"] === "number" ? body["payloadBytes"] : 0;
      if (payloadBytes > 65536) {
        return Response.json(
          { error: "WORKER_PAYLOAD_TOO_LARGE", code: "WORKER_PAYLOAD_TOO_LARGE" },
          { status: 413 },
        );
      }
      const projectRef = String(body["projectRef"] ?? "");
      const group = String(body["group"] ?? "");
      const queueName = String(body["queueName"] ?? "");
      const shardCount = typeof body["shardCount"] === "number" ? body["shardCount"] : 1;
      const operationId = String(body["operationId"] ?? "");
      const orderingKey =
        typeof body["orderingKey"] === "string" && body["orderingKey"].length > 0
          ? body["orderingKey"]
          : operationId;
      const fingerprint = String(body["fingerprint"] ?? "");
      const maxGroup =
        typeof body["maxGroupInflight"] === "number" ? body["maxGroupInflight"] : 64;

      const physicalQueue = boundedQueueName(queueName, shardCount, orderingKey);
      const shardMatch = /_s([0-9a-z]{2})$/.exec(physicalQueue);
      const shard = shardMatch ? Number.parseInt(shardMatch[1]!, 36) : 0;

      const gKey = `${projectRef}:${group}`;
      const state = admissionGroups.get(gKey) ?? {
        maxGroup,
        outstanding: 0,
        ops: new Map(),
      };
      state.maxGroup = maxGroup;

      const existing = state.ops.get(operationId);
      if (existing) {
        if (existing.fingerprint !== fingerprint) {
          return Response.json(
            { error: "WORKER_ADMISSION_INVALID", code: "WORKER_ADMISSION_INVALID" },
            { status: 400 },
          );
        }
        return Response.json({
          admitted: true,
          replay: true,
          code: null,
          shard,
          physicalQueue,
          groupOutstanding: state.outstanding,
          projectOutstanding: state.outstanding,
        });
      }

      if (state.outstanding >= state.maxGroup) {
        return Response.json(
          { error: "WORKER_QUEUE_FULL", code: "WORKER_QUEUE_FULL" },
          { status: 429 },
        );
      }

      state.ops.set(operationId, { fingerprint, released: false });
      state.outstanding += 1;
      admissionGroups.set(gKey, state);

      return Response.json({
        admitted: true,
        replay: false,
        code: null,
        shard,
        physicalQueue,
        groupOutstanding: state.outstanding,
        projectOutstanding: state.outstanding,
      });
    }

    if (url.pathname === "/v1/admission/release") {
      const projectRef = String(body["projectRef"] ?? "");
      const group = String(body["group"] ?? "");
      const operationId = String(body["operationId"] ?? "");
      const gKey = `${projectRef}:${group}`;
      const state = admissionGroups.get(gKey);
      let released = false;
      if (state) {
        const op = state.ops.get(operationId);
        if (op && !op.released) {
          op.released = true;
          state.outstanding = Math.max(0, state.outstanding - 1);
          released = true;
        }
      }
      const rem = state?.outstanding ?? 0;
      return Response.json({
        released,
        groupOutstanding: rem,
        projectOutstanding: rem,
      });
    }

    if (url.pathname === "/v1/outbox/plan-batch") {
      const maxAttempts = typeof body["maxAttempts"] === "number" ? body["maxAttempts"] : 4;
      const registered = new Set<string>(
        Array.isArray(body["registeredHandlers"])
          ? body["registeredHandlers"].filter((x): x is string => typeof x === "string")
          : [],
      );
      const hasDefault = body["hasDefaultHandler"] === true;
      const policy = normalizeJobPolicy({
        ...(isObj(body["retryPolicy"]) ? body["retryPolicy"] : {}),
        maxRetries: Math.max(0, maxAttempts - 1),
      });
      const rawItems = Array.isArray(body["items"]) ? body["items"] : [];
      const items = rawItems.map((it: unknown) => {
        if (!isObj(it)) throw new Error("invalid item");
        const eventId = String(it["eventId"]);
        const queueName = String(it["queueName"]);
        const eventType = String(it["eventType"]);
        const attempt = Number(it["attempts"] ?? 0) + 1;
        const idempotencyKey = `supacloud-outbox:${queueName}:${eventId}`;
        const queueKey = `queue:${queueName}`;
        if (registered.has(eventType)) {
          return {
            eventId,
            queueName,
            eventType,
            attempt,
            idempotencyKey,
            routeKind: "event_type",
            handlerKey: eventType,
            immediateDlqError: null,
          };
        }
        if (registered.has(queueKey)) {
          return {
            eventId,
            queueName,
            eventType,
            attempt,
            idempotencyKey,
            routeKind: "queue",
            handlerKey: queueKey,
            immediateDlqError: null,
          };
        }
        if (registered.has("*")) {
          return {
            eventId,
            queueName,
            eventType,
            attempt,
            idempotencyKey,
            routeKind: "wildcard",
            handlerKey: "*",
            immediateDlqError: null,
          };
        }
        if (hasDefault) {
          return {
            eventId,
            queueName,
            eventType,
            attempt,
            idempotencyKey,
            routeKind: "default",
            handlerKey: null,
            immediateDlqError: null,
          };
        }
        return {
          eventId,
          queueName,
          eventType,
          attempt,
          idempotencyKey,
          routeKind: "unroutable",
          handlerKey: null,
          immediateDlqError: `No outbox handler registered for event_type=${eventType}`,
        };
      });
      return Response.json({ maxAttempts, policy, items });
    }

    if (url.pathname === "/v1/outbox/evaluate-outcomes") {
      const nowIso = String(body["nowIso"]);
      const nowMs = Date.parse(nowIso);
      const maxAttempts = typeof body["maxAttempts"] === "number" ? body["maxAttempts"] : 4;
      const policy = normalizeJobPolicy({
        ...(isObj(body["policy"]) ? body["policy"] : {}),
        maxRetries: Math.max(0, maxAttempts - 1),
      });
      const outcomes = Array.isArray(body["outcomes"]) ? body["outcomes"] : [];
      let delivered = 0;
      let retried = 0;
      let deadLettered = 0;
      const transitions = outcomes.map((raw: unknown) => {
        if (!isObj(raw)) throw new Error("invalid outcome");
        const eventId = String(raw["eventId"]);
        const attempt = Number(raw["attempt"]);
        if (raw["delivered"] === true) {
          delivered += 1;
          return {
            eventId,
            attempt,
            nextStatus: "delivered",
            nextAttemptAtIso: nowIso,
            errorMessage: null,
          };
        }
        const exhausted = raw["unroutable"] === true || attempt >= maxAttempts;
        const delaySec = exhausted ? 0 : retryDelaySeconds(policy, attempt);
        const nextIso =
          delaySec === 0 ? nowIso : new Date(nowMs + delaySec * 1000).toISOString();
        if (exhausted) deadLettered += 1;
        else retried += 1;
        const errText =
          typeof raw["errorMessage"] === "string" && raw["errorMessage"].trim().length > 0
            ? raw["errorMessage"].trim().slice(0, 512)
            : "OUTBOX_DISPATCH_FAILED";
        return {
          eventId,
          attempt,
          nextStatus: exhausted ? "dlq" : "pending",
          nextAttemptAtIso: nextIso,
          errorMessage: errText,
        };
      });
      return Response.json({
        claimed: outcomes.length,
        delivered,
        retried,
        deadLettered,
        transitions,
      });
    }

    if (url.pathname === "/v1/sla/evaluate") {
      const nowMs = Date.parse(String(body["nowIso"]));
      const wf = isObj(body["workflow"]) ? body["workflow"] : {};
      const wfKey = String(wf["key"] ?? "");
      const terminal = new Set<string>(
        Array.isArray(wf["terminal"])
          ? wf["terminal"].filter((x): x is string => typeof x === "string")
          : [],
      );
      const transitions = Array.isArray(wf["transitions"]) ? wf["transitions"] : [];
      const policies = Array.isArray(body["slaPolicies"]) ? body["slaPolicies"] : [];
      const policyMap = new Map<
        string,
        { slaHours: number; escalationEvent: string | null; escalationRole: string }
      >();
      for (const p of policies) {
        if (isObj(p) && typeof p["state"] === "string" && typeof p["slaHours"] === "number") {
          policyMap.set(p["state"], {
            slaHours: p["slaHours"],
            escalationEvent:
              typeof p["escalationEvent"] === "string" ? p["escalationEvent"] : null,
            escalationRole: String(p["escalationRole"] ?? ""),
          });
        }
      }
      const already = new Set<string>(
        Array.isArray(body["alreadyEscalatedKeys"])
          ? body["alreadyEscalatedKeys"].filter((x): x is string => typeof x === "string")
          : [],
      );
      const instances = Array.isArray(body["instances"]) ? body["instances"] : [];
      let skippedTerminal = 0;
      let skippedAlreadyEscalated = 0;
      const actions: Record<string, unknown>[] = [];

      for (const raw of instances) {
        if (!isObj(raw)) continue;
        const defKey = String(raw["definitionKey"]);
        const state = String(raw["state"]);
        if (defKey !== wfKey) continue;
        if (terminal.has(state)) {
          skippedTerminal += 1;
          continue;
        }
        const pol = policyMap.get(state);
        if (!pol) continue;
        const enteredMs = Date.parse(String(raw["enteredStateAtIso"]));
        const deadlineMs = enteredMs + Math.round(pol.slaHours * 3_600_000);
        if (nowMs < deadlineMs) continue;

        const tenantId = String(raw["tenantId"]);
        const entityId = String(raw["entityId"]);
        const rowVersion = Number(raw["rowVersion"]);
        const idempotencyKey = stableJobKey(
          "approval-sla",
          `${defKey}:${tenantId}:${entityId}:${state}:${rowVersion}`,
        );
        if (already.has(idempotencyKey)) {
          skippedAlreadyEscalated += 1;
          continue;
        }
        already.add(idempotencyKey);
        let targetState: string | null = null;
        if (pol.escalationEvent !== null) {
          for (const tr of transitions) {
            if (isObj(tr) && tr["from"] === state && tr["event"] === pol.escalationEvent) {
              targetState = String(tr["to"]);
              break;
            }
          }
        }
        actions.push({
          idempotencyKey,
          definitionKey: defKey,
          tenantId,
          entityId,
          fromState: state,
          targetState,
          escalationEvent: pol.escalationEvent,
          escalationRole: pol.escalationRole,
          overdueMs: nowMs - deadlineMs,
          expectedRowVersion: rowVersion,
        });
      }

      return Response.json({
        scanned: instances.length,
        overdue: actions.length,
        skippedTerminal,
        skippedAlreadyEscalated,
        actions,
      });
    }

    return Response.json({ error: "NOT_FOUND" }, { status: 404 });
  };

  const config: NativeSupervisorClientConfig = {
    endpoint: LOOPBACK_ENDPOINT,
    token: VALID_TOKEN,
    timeoutMs: 1000,
    fetchImpl,
  };

  return {
    config,
    callLog,
    admissionGroups,
    setOffline(next: boolean) {
      forceOffline = next;
    },
  };
}

describe("packages/worker -> crates/worker-supervisor native hot-path bridge", () => {
  test("normalizeAccounting enforces endpoint security, stream bounds, and lossless u128 octets", async () => {
    const harness = createInProcessSupervisorHarness();
    const request: AccountingRequest = {
      schemaVersion: 1,
      projectRef: "tenant-alpha",
      operationId: "op:acct:99",
      records: [
        {
          sessionId: "sess-1",
          sequence: "1",
          kind: "interim",
          inputOctets: "18446744073709551615",
          outputOctets: "9007199254740993",
          recordedAt: "2026-10-04T08:00:00+08:00",
        },
      ],
    };

    const res = await normalizeAccounting(LOOPBACK_ENDPOINT, VALID_TOKEN, request, {
      signal: new AbortController().signal,
      timeoutMs: 500,
      fetchImpl: harness.config.fetchImpl!,
    });
    expect(res.records[0]?.inputOctets).toBe("18446744073709551615");
    expect(res.records[0]?.outputOctets).toBe("9007199254740993");
    expect(res.records[0]?.recordedAt).toBe("2026-10-04T00:00:00Z");

    // Plain HTTP to non-loopback host must be rejected before network dispatch
    await expect(
      normalizeAccounting(NON_LOOPBACK_ENDPOINT, VALID_TOKEN, request, {
        signal: new AbortController().signal,
        timeoutMs: 500,
        fetchImpl: harness.config.fetchImpl!,
      }),
    ).rejects.toThrow("NATIVE_CONFIG_INVALID");

    // Oversized >1 MiB response stream must abort cleanly
    const oversizedFetch: NativeFetchFn = async () =>
      new Response("x".repeat(1024 * 1024 + 32), { status: 200 });
    await expect(
      normalizeAccounting(LOOPBACK_ENDPOINT, VALID_TOKEN, request, {
        signal: new AbortController().signal,
        timeoutMs: 500,
        fetchImpl: oversizedFetch,
      }),
    ).rejects.toThrow("NATIVE_EXECUTION_FAILED");
  });

  test("createNativePgmqWakeup and createNativeAdaptivePoller coalesce wakeups and support graceful fallback", async () => {
    const harness = createInProcessSupervisorHarness();
    const notified: Array<{ channel: string; payload: string }> = [];
    const wakeup = createNativePgmqWakeup(
      {
        async notify(channel, payload) {
          notified.push({ channel, payload });
        },
        async wait() {},
      },
      "scw_orders",
      harness.config,
      { projectRef: "tenant-alpha" },
    );

    const verified = await wakeup.verifyChannel();
    expect(verified).toHaveLength(63);
    expect(verified).toBe(wakeup.channel);

    const poller = createNativeAdaptivePoller(
      harness.config,
      { projectRef: "tenant-alpha", queueName: "scw_orders" },
      { minIntervalMs: 20, maxIntervalMs: 200, idleBackoffFactor: 2, fallbackOnError: true },
    );

    const empty1 = await poller.next(0);
    expect(empty1.recommendedSleepMs).toBe(40);
    expect(empty1.immediateRewake).toBe(false);

    // Emit dual-path wakeup signal; next empty poll must immediately rewake (0ms sleep)
    const sig = await wakeup.signal("order:1001");
    expect(notified).toHaveLength(1);
    expect(notified[0]?.payload).toBe("order:1001");
    expect(sig?.pendingWakeups).toBe(1);

    const rewake = await poller.next(0);
    expect(rewake.immediateRewake).toBe(true);
    expect(rewake.recommendedSleepMs).toBe(0);
    expect(rewake.coalescedWakeupsDrained).toBe(1);
    expect(rewake.lastWakeupJobKey).toBe("order:1001");

    // Take supervisor offline -> fallbackOnError keeps poller operational
    harness.setOffline(true);
    const degraded = await poller.next(0);
    expect(degraded.immediateRewake).toBe(false);
    expect(degraded.recommendedSleepMs).toBeGreaterThanOrEqual(40);
  });

  test("submitBoundedTaskWithSupervisor pre-sheds backpressure before SQL and releases slots on DB error", async () => {
    const harness = createInProcessSupervisorHarness();
    let beginCalls = 0;
    const enqueuedQueues: string[] = [];
    let failNextDb = false;

    const fakeSql = {
      async begin(
        _isolation: string,
        fn: (tx: unknown) => Promise<{ value: string; messageId: string | null; replay: boolean }>,
      ) {
        beginCalls += 1;
        const txTag = async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const text = strings.join("?");
          if (text.includes("enqueue_bounded")) {
            if (failNextDb) {
              throw new Error("simulated pg deadlock");
            }
            enqueuedQueues.push(String(values[1]));
            return [{ id: "42" }];
          }
          return [];
        };
        return fn(txTag);
      },
    } as unknown as SQL;

    const ok1 = await submitBoundedTaskWithSupervisor(
      fakeSql,
      {
        projectRef: "tenant-alpha",
        group: "reports",
        queueName: "scw_reports",
        taskKey: "report.build",
        shardCount: 8,
        orderingKey: "org-77",
        maxGroupInflight: 1,
      },
      harness.config,
      { operationId: "op-1", estimatedPayloadBytes: 512 },
      async () => ({
        replay: false,
        value: "queued-1",
        idempotencyKey: "idem-1",
        input: { reportId: 1 },
      }),
    );
    expect(ok1.messageId).toBe("42");
    expect(ok1.physicalQueue).toBe(boundedQueueName("scw_reports", 8, "org-77"));
    expect(enqueuedQueues[0]).toBe(ok1.physicalQueue);
    expect(beginCalls).toBe(1);

    // Second concurrent operation exceeds maxGroupInflight=1 -> rejected BEFORE sql.begin!
    await expect(
      submitBoundedTaskWithSupervisor(
        fakeSql,
        {
          projectRef: "tenant-alpha",
          group: "reports",
          queueName: "scw_reports",
          taskKey: "report.build",
          shardCount: 8,
          orderingKey: "org-78",
          maxGroupInflight: 1,
        },
        harness.config,
        { operationId: "op-2", estimatedPayloadBytes: 512 },
        async () => ({
          replay: false,
          value: "queued-2",
          idempotencyKey: "idem-2",
          input: { reportId: 2 },
        }),
      ),
    ).rejects.toMatchObject({
      code: "WORKER_QUEUE_FULL",
    } satisfies Partial<AdmissionError>);
    expect(beginCalls).toBe(1);

    // Verify automatic slot release on DB transaction failure
    failNextDb = true;
    await expect(
      submitBoundedTaskWithSupervisor(
        fakeSql,
        {
          projectRef: "tenant-alpha",
          group: "exports",
          queueName: "scw_exports",
          taskKey: "export.csv",
          maxGroupInflight: 1,
        },
        harness.config,
        { operationId: "exp-1", estimatedPayloadBytes: 128 },
        async () => ({
          replay: false,
          value: "exp",
          idempotencyKey: "idem-exp-1",
          input: { ok: true },
        }),
      ),
    ).rejects.toThrow("WORKER_ADMISSION_FAILED");
    expect(harness.admissionGroups.get("tenant-alpha:exports")?.outstanding).toBe(0);
  });

  test("createOutboxRelayEngine delegates batch routing and backoff/DLQ evaluation to nativeSupervisor", async () => {
    const harness = createInProcessSupervisorHarness();
    const baseTime = new Date("2026-12-19T10:00:00.000Z");
    let now = baseTime;

    const makeEvent = (id: string, eventType: string): SupacloudOutboxEventRow => ({
      id,
      queue_name: "orders",
      event_type: eventType,
      source_table: "orders",
      record_pk: id,
      tenant_id: "t-1",
      actor_id: "u-1",
      payload: {
        specversion: "1.0",
        type: eventType,
        source: "urn:supacloud:orders",
        data: { id },
      },
      created_at: baseTime.toISOString(),
    });

    const store = createMemoryOutboxRelayStore([
      makeEvent("1", "order.paid"),
      makeEvent("2", "order.flaky"),
      makeEvent("3", "order.unmapped"),
    ]);

    let flakyAttempts = 0;
    const engine = createOutboxRelayEngine({
      store,
      maxAttempts: 2,
      retryPolicy: { baseDelaySeconds: 10, maxDelaySeconds: 60 },
      clock: () => now,
      nativeSupervisor: harness.config,
      handlers: {
        "order.paid": async () => {},
        "order.flaky": async () => {
          flakyAttempts += 1;
          throw new Error("downstream webhook 503");
        },
      },
    });

    const first = await engine.pumpOnce();
    expect(first).toEqual({
      claimed: 3,
      delivered: 1,
      retried: 1,
      deadLettered: 1,
    });

    // Advance past 10s backoff so event "2" exhausts attempt 2 -> moves to DLQ
    now = new Date(baseTime.getTime() + 11_000);
    const second = await engine.pumpOnce();
    expect(second).toEqual({
      claimed: 1,
      delivered: 0,
      retried: 0,
      deadLettered: 1,
    });
    expect(flakyAttempts).toBe(2);
    expect(harness.callLog.filter((c) => c === "POST /v1/outbox/plan-batch")).toHaveLength(2);
    expect(harness.callLog.filter((c) => c === "POST /v1/outbox/evaluate-outcomes")).toHaveLength(2);
  });

  test("createApprovalSlaSweeper delegates overdue deadline and transition graph evaluation to nativeSupervisor", async () => {
    const harness = createInProcessSupervisorHarness();
    const workflow: WorkerApprovalWorkflowDefinition<
      "draft" | "pending_review" | "escalated" | "approved",
      "submit" | "timeout_escalate" | "approve"
    > = {
      key: "contract_review",
      version: "1.0.0",
      initial: "draft",
      states: ["draft", "pending_review", "escalated", "approved"],
      terminal: ["approved"],
      transitions: [
        { from: "draft", event: "submit", to: "pending_review", guard: "authenticated" },
        {
          from: "pending_review",
          event: "timeout_escalate",
          to: "escalated",
          guard: "system_sla",
        },
        { from: "escalated", event: "approve", to: "approved", guard: "director" },
      ],
    };

    const escalatedEntities: string[] = [];
    const sweeper = createApprovalSlaSweeper({
      workflow,
      slaPolicies: [
        {
          state: "pending_review",
          slaHours: 2,
          escalationEvent: "timeout_escalate",
          escalationRole: "legal_director",
        },
      ],
      clock: () => new Date("2026-12-19T12:30:00.000Z"),
      nativeSupervisor: harness.config,
      async listActiveInstances() {
        return [
          {
            definitionKey: "contract_review",
            definitionVersion: "1.0.0",
            tenantId: "tenant-1",
            entityId: "contract-501",
            state: "pending_review",
            rowVersion: 3,
            enteredStateAtIso: "2026-12-19T09:30:00.000Z",
          },
          {
            definitionKey: "contract_review",
            definitionVersion: "1.0.0",
            tenantId: "tenant-1",
            entityId: "contract-502",
            state: "approved",
            rowVersion: 4,
            enteredStateAtIso: "2026-12-19T08:00:00.000Z",
          },
        ];
      },
      async onEscalate(action) {
        escalatedEntities.push(`${action.entityId}->${action.targetState}`);
      },
    });

    const sweep1 = await sweeper.sweepOnce();
    expect(sweep1.scanned).toBe(2);
    expect(sweep1.overdue).toBe(1);
    expect(sweep1.skippedTerminal).toBe(1);
    expect(sweep1.actions[0]?.targetState).toBe("escalated");
    expect(sweep1.actions[0]?.overdueMs).toBe(3_600_000);
    expect(escalatedEntities).toEqual(["contract-501->escalated"]);

    // Second sweep suppresses duplicate escalation for same rowVersion
    const sweep2 = await sweeper.sweepOnce();
    expect(sweep2.overdue).toBe(0);
    expect(sweep2.skippedAlreadyEscalated).toBe(1);
    expect(escalatedEntities).toHaveLength(1);
  });

  test("supports WORKER_SUPERVISOR_UDS_PATH and Bun fetch unix sockets with strict sun_path validation", async () => {
    // 1. Validate sun_path & traversal security guards
    expect(validateUnixSocketPath("/tmp/supacloud-ws.sock")).toBe("/tmp/supacloud-ws.sock");
    expect(() => validateUnixSocketPath("relative/sup.sock")).toThrow("NATIVE_CONFIG_INVALID");
    expect(() => validateUnixSocketPath("//double/slash.sock")).toThrow("NATIVE_CONFIG_INVALID");
    expect(() => validateUnixSocketPath("/tmp/../escape.sock")).toThrow("NATIVE_CONFIG_INVALID");
    expect(() => validateUnixSocketPath("/tmp/bad .sock")).toThrow("NATIVE_CONFIG_INVALID");
    expect(() => validateUnixSocketPath(`/${"a".repeat(104)}.sock`)).toThrow(
      "NATIVE_CONFIG_INVALID",
    );

    // 2. Verify nativeSupervisorFromEnvironment wires WORKER_SUPERVISOR_UDS_PATH and passes init.unix
    const harness = createInProcessSupervisorHarness();
    const observedUnixPaths: Array<string | undefined> = [];
    const envCfg = nativeSupervisorFromEnvironment(
      {
        WORKER_SUPERVISOR_UDS_PATH: "/tmp/scw-env-test.sock",
        WORKER_SUPERVISOR_INTERNAL_TOKEN: VALID_TOKEN,
      },
      {
        fetchImpl: async (input, init) => {
          observedUnixPaths.push(init?.unix);
          return harness.config.fetchImpl!(input, init);
        },
      },
    );
    expect(envCfg.unixSocketPath).toBe("/tmp/scw-env-test.sock");
    expect(envCfg.endpoint).toBeUndefined();

    const pollViaUds = await evaluateNativePollInterval(envCfg, {
      projectRef: "tenant-uds",
      queueName: "scw_uds_orders",
      policy: { minIntervalMs: 25, maxIntervalMs: 250, idleBackoffFactor: 2 },
      messageCount: 0,
    });
    expect(pollViaUds.recommendedSleepMs).toBe(50);
    expect(observedUnixPaths).toEqual(["/tmp/scw-env-test.sock"]);

    // 3. Real Bun.serve({ unix }) + globalThis.fetch(..., { unix }) roundtrip over /tmp UNIX socket
    const { mkdtemp, rm } = await import("node:fs/promises");
    const { join } = await import("node:path");
    const sockDir = await mkdtemp("/tmp/scw-uds-");
    const sockPath = join(sockDir, "supervisor.sock");
    let server: ReturnType<typeof Bun.serve> | undefined;
    try {
      server = Bun.serve({
        unix: sockPath,
        fetch(req) {
          return harness.config.fetchImpl!(req.url, {
            method: req.method,
            headers: req.headers,
            ...(req.body ? {} : {}),
          });
        },
      });
    } catch {
      // If a restricted sandbox blocks AF_UNIX bind, still verify unix:// URI forwarding via fetchImpl
      await rm(sockDir, { recursive: true, force: true });
      const acctViaUri = await normalizeAccounting(
        "unix:///tmp/scw-env-test.sock",
        VALID_TOKEN,
        {
          schemaVersion: 1,
          projectRef: "tenant-uds",
          operationId: "op:uds:1",
          records: [
            {
              sessionId: "s1",
              sequence: "1",
              kind: "interim",
              inputOctets: "18446744073709551615",
              outputOctets: "42",
              recordedAt: "2026-10-04T08:00:00+08:00",
            },
          ],
        },
        {
          signal: new AbortController().signal,
          timeoutMs: 500,
          fetchImpl: envCfg.fetchImpl!,
        },
      );
      expect(acctViaUri.records[0]?.recordedAt).toBe("2026-10-04T00:00:00Z");
      return;
    }

    // Re-create Bun.serve reading request body text cleanly for full JSON roundtrip
    server.stop(true);
    server = Bun.serve({
      unix: sockPath,
      async fetch(req) {
        const bodyText = await req.text();
        return harness.config.fetchImpl!(req.url, {
          method: req.method,
          headers: req.headers,
          body: bodyText,
        });
      },
    });

    try {
      const liveUdsCfg = nativeSupervisorFromEnvironment({
        WORKER_SUPERVISOR_UDS_PATH: sockPath,
        WORKER_SUPERVISOR_INTERNAL_TOKEN: VALID_TOKEN,
      });

      const liveAcct = await normalizeAccounting(
        `unix://${sockPath}`,
        VALID_TOKEN,
        {
          schemaVersion: 1,
          projectRef: "tenant-uds",
          operationId: "op:uds:live",
          records: [
            {
              sessionId: "s1",
              sequence: "1",
              kind: "interim",
              inputOctets: "18446744073709551615",
              outputOctets: "9007199254740993",
              recordedAt: "2026-10-04T08:00:00+08:00",
            },
          ],
        },
        { signal: new AbortController().signal, timeoutMs: 1000 },
      );
      expect(liveAcct.records[0]?.inputOctets).toBe("18446744073709551615");
      expect(liveAcct.records[0]?.recordedAt).toBe("2026-10-04T00:00:00Z");

      const liveAdmit = await evaluateNativeBoundedAdmission(liveUdsCfg, {
        projectRef: "tenant-uds",
        group: "reports",
        queueName: "scw_reports",
        shardCount: 8,
        orderingKey: "org-uds-1",
        operationId: "op-uds-1",
        fingerprint: "f".repeat(64),
        payloadBytes: 256,
        maxGroupInflight: 4,
      });
      expect(liveAdmit.admitted).toBe(true);
      expect(liveAdmit.physicalQueue).toBe(boundedQueueName("scw_reports", 8, "org-uds-1"));
    } finally {
      server.stop(true);
      await rm(sockDir, { recursive: true, force: true });
    }
  });

  test("honors canonical DEFAULT_WORKER_SUPERVISOR_UDS_PATH and explicit disabled TCP fallback", () => {
    const defaultCfg = nativeSupervisorFromEnvironment({
      WORKER_SUPERVISOR_UDS_PATH: "/run/supacloud/worker-supervisor.sock",
      WORKER_SUPERVISOR_INTERNAL_TOKEN: VALID_TOKEN,
    });
    expect(defaultCfg.unixSocketPath).toBe("/run/supacloud/worker-supervisor.sock");
    expect(defaultCfg.endpoint).toBeUndefined();

    for (const optOut of ["disabled", "OFF", "none", "false", "0"]) {
      const tcpFallbackCfg = nativeSupervisorFromEnvironment({
        WORKER_SUPERVISOR_UDS_PATH: optOut,
        WORKER_SUPERVISOR_INTERNAL_TOKEN: VALID_TOKEN,
      });
      expect(tcpFallbackCfg.unixSocketPath).toBeUndefined();
      expect(tcpFallbackCfg.endpoint).toContain("127.0.0.1:9114");
    }
  });

  test("supports Wave 15 regionalPgmqQueueName, regional wakeup mesh relay, and cross-region poll deferral", async () => {
    expect(regionalPgmqQueueName("scw_invoices")).toBe("scw_invoices");
    expect(regionalPgmqQueueName("scw_invoices", "local")).toBe("scw_invoices");
    expect(regionalPgmqQueueName("scw_invoices", "AP-Southeast-1")).toBe(
      "scw_invoices__r_ap_southeast_1",
    );
    expect(() => regionalPgmqQueueName("scw_invoices", "bad/region")).toThrow(
      "WORKER_REGION_INVALID",
    );

    const harness = createInProcessSupervisorHarness();
    const wakeup = createNativePgmqWakeup(
      {
        async notify() {},
        async wait() {},
      },
      "scw_invoices",
      harness.config,
      { projectRef: "tenant-geo", preferredRegion: "AP-Southeast-1" },
    );
    const sig = await wakeup.signal("inv:42");
    expect(sig?.preferredRegion).toBe("ap-southeast-1");
    expect(sig?.meshPeersWoken).toBe(1);

    // Remote worker in eu-central-1 defers empty polls on queue targeting ap-southeast-1
    const remotePoller = createNativeAdaptivePoller(
      harness.config,
      {
        projectRef: "tenant-geo",
        queueName: "scw_invoices_eu_mirror",
        preferredRegion: "ap-southeast-1",
        workerRegion: "eu-central-1",
      },
      {
        minIntervalMs: 25,
        maxIntervalMs: 1000,
        idleBackoffFactor: 1.5,
        regionAffinityDeferMs: 350,
        fallbackOnError: true,
      },
    );
    const deferred = await remotePoller.next(0);
    expect(deferred.regionAffinityDeferred).toBe(true);
    expect(deferred.recommendedSleepMs).toBe(350);

    // Fallback mode preserves cross-region deferral deterministically
    harness.setOffline(true);
    const fallbackDeferred = await remotePoller.next(0);
    expect(fallbackDeferred.regionAffinityDeferred).toBe(true);
    expect(fallbackDeferred.recommendedSleepMs).toBe(350);
  });
});
