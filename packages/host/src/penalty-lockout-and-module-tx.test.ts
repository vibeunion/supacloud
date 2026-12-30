import { describe, expect, test } from "bun:test";
import type {
  CommandStore,
  CommandStoreSession,
  OperationReference,
  StoredCommand,
} from "@supacloud/contracts";
import {
  ApplicationError,
  createApplication,
  createHttpPolicySuite,
  createMemoryCommandIdempotencyStore,
  createModuleCommandGovernance,
  createOutcomePenaltyLockoutStore,
  createPenaltyLockoutPolicy,
  createPostgresHttpPolicyStores,
  HTTP_POLICY_STORE_SQL,
  HttpPolicyConfigurationError,
  IDEMPOTENCY_KEY_HEADER,
  IDEMPOTENT_REPLAY_HEADER,
  t,
  type BunNativeCompiledModule,
  type HttpPolicyDatabase,
} from "./index";

const LOCAL_ORIGIN = ["http:", "", "127.0.0.1"].join("/");
const AUTH_ORIGIN = ["https:", "", "auth.test"].join("/");

describe("OutcomePenaltyLockoutStore & createPenaltyLockoutPolicy", () => {
  test("locks after N consecutive failures, resets on success while unlocked, and fails closed on capacity exhaustion", async () => {
    let clockMs = 1_000_000;
    const store = createOutcomePenaltyLockoutStore({
      maxEntries: 2,
      now: () => clockMs,
    });

    const initial = await store.check("k1", 3);
    expect(initial).toEqual({
      locked: false,
      failures: 0,
      remainingAttempts: 3,
      retryAfterSeconds: 0,
      lockedUntil: 0,
    });

    // 2 failures followed by a valid outcome -> resets counter cleanly
    expect(
      (await store.recordFailure("k1", 3, 60_000, 900_000)).remainingAttempts,
    ).toBe(2);
    expect(
      (await store.recordFailure("k1", 3, 60_000, 900_000)).remainingAttempts,
    ).toBe(1);
    await store.recordSuccess("k1");
    expect((await store.check("k1", 3)).failures).toBe(0);

    // 3 consecutive failures -> 15-minute lockout
    await store.recordFailure("k1", 3, 60_000, 900_000);
    await store.recordFailure("k1", 3, 60_000, 900_000);
    const third = await store.recordFailure("k1", 3, 60_000, 900_000);
    expect(third.locked).toBe(true);
    expect(third.remainingAttempts).toBe(0);
    expect(third.retryAfterSeconds).toBe(900);

    // Active lockout cannot be prematurely cleared by recordSuccess
    await store.recordSuccess("k1");
    expect((await store.check("k1", 3)).locked).toBe(true);

    // Capacity exhaustion fails closed when active entries fill the store
    await store.recordFailure("k2", 3, 60_000, 900_000);
    expect(() => store.recordFailure("k3", 3, 60_000, 900_000)).toThrow(
      "capacity exhausted",
    );

    // Advance past 15m lockout -> sweeps expired entries and unlocks k1
    clockMs += 900_001;
    expect((await store.check("k1", 3)).locked).toBe(false);
    expect((await store.recordFailure("k3", 3, 60_000, 900_000)).failures).toBe(
      1,
    );
  });

  test("enforces query+IP scoped brute-force lockout via createHttpPolicySuite without invoking handler while locked", async () => {
    let clockMs = 5_000_000;
    const penaltyLockoutStore = createOutcomePenaltyLockoutStore({
      now: () => clockMs,
    });
    let handlerInvocations = 0;

    const ledgerModule: BunNativeCompiledModule = {
      name: "partner-ledger",
      createServices: () => ({
        ledgerController: {
          queryLedger(req: { query?: Record<string, unknown> }) {
            handlerInvocations += 1;
            const ref = String(req.query?.["ref"] ?? "");
            const tail = String(req.query?.["tail"] ?? "");
            if (tail !== "8899") {
              throw new ApplicationError("Phone tail verification failed", {
                status: 403,
                code: "PHONE_TAIL_MISMATCH",
              });
            }
            return { ref, settledAmount: 12800 };
          },
        },
      }),
      controllers: [
        {
          path: "/public",
          serviceKey: "ledgerController",
          scope: "application",
          routes: [
            {
              method: "GET",
              path: "/partner-ledger",
              handler: "queryLedger",
              query: t.Object({ ref: t.String(), tail: t.String() }),
              data: {
                httpPolicies: [
                  {
                    name: "penaltyLockout",
                    options: {
                      maxFailures: 5,
                      windowMs: 900_000,
                      lockoutMs: 900_000,
                      scope: "ip",
                      scopeQuery: ["ref"],
                      code: "PARTNER_LEDGER_LOCKED",
                    },
                  },
                ],
              },
            },
          ],
        },
      ],
      registerRoutes(register) {
        const ctrl = this.controllers[0]!;
        register(ctrl, ctrl.routes[0]!, "/public/partner-ledger");
      },
    };

    const suite = createHttpPolicySuite({
      auth: {
        issuer: AUTH_ORIGIN,
        audience: "supacloud",
        clientId: "test-client",
        projectId: "proj-1",
        jwksUrl: `${AUTH_ORIGIN}/.well-known/jwks.json`,
        resolveAccess: async () => ({
          projectId: "proj-1",
          tenantId: "t1",
          permissions: [],
        }),
      },
      penaltyLockoutStore,
    });

    const app = createApplication({
      modules: [ledgerModule],
      ...suite,
    });

    const makeReq = (ref: string, tail: string, ip: string) =>
      new Request(
        `${LOCAL_ORIGIN}/public/partner-ledger?ref=${ref}&tail=${tail}`,
        {
          headers: { "x-forwarded-for": `${ip}, 10.0.0.1` },
        },
      );

    // 2 wrong guesses followed by correct tail -> resets penalty counter
    expect(
      (await app.fetch(makeReq("CD_WRAP_01", "0001", "203.0.113.5"))).status,
    ).toBe(403);
    expect(
      (await app.fetch(makeReq("CD_WRAP_01", "0002", "203.0.113.5"))).status,
    ).toBe(403);
    const okBeforeLock = await app.fetch(
      makeReq("CD_WRAP_01", "8899", "203.0.113.5"),
    );
    expect(okBeforeLock.status).toBe(200);

    // 5 consecutive wrong guesses on CD_WRAP_01 from 203.0.113.5 -> locks for 900s
    for (let i = 0; i < 5; i += 1) {
      const res = await app.fetch(
        makeReq("CD_WRAP_01", `100${i}`, "203.0.113.5"),
      );
      expect(res.status).toBe(403);
      expect(res.headers.get("x-penalty-remaining-attempts")).toBe(
        String(4 - i),
      );
    }

    const countBeforeBlockedCall = handlerInvocations;
    // 6th attempt (even with right tail) is short-circuited at HTTP policy layer with 429
    const lockedRes = await app.fetch(
      makeReq("CD_WRAP_01", "8899", "203.0.113.5"),
    );
    expect(lockedRes.status).toBe(429);
    expect(lockedRes.headers.get("retry-after")).toBe("900");
    expect(await lockedRes.json()).toMatchObject({
      ok: false,
      code: "PARTNER_LEDGER_LOCKED",
      retryAfterSeconds: 900,
    });
    expect(handlerInvocations).toBe(countBeforeBlockedCall);

    // Different referral code or different IP remains unaffected
    expect(
      (await app.fetch(makeReq("CD_WRAP_02", "8899", "203.0.113.5"))).status,
    ).toBe(200);
    expect(
      (await app.fetch(makeReq("CD_WRAP_01", "8899", "198.51.100.8"))).status,
    ).toBe(200);

    // After 15 minutes expire, access resumes
    clockMs += 900_001;
    expect(
      (await app.fetch(makeReq("CD_WRAP_01", "8899", "203.0.113.5"))).status,
    ).toBe(200);
  });

  test("validates standalone policy options and PostgreSQL penalty store SQL wiring", async () => {
    const store = createOutcomePenaltyLockoutStore();
    expect(() =>
      createPenaltyLockoutPolicy({
        store,
        maxFailures: 5,
        windowMs: 60_000,
        lockoutMs: 60_000,
        failStatuses: [403],
        resetStatuses: [200],
      }),
    ).not.toThrow();

    expect(() =>
      createPenaltyLockoutPolicy({
        store,
        maxFailures: 5,
        windowMs: 60_000,
        lockoutMs: 60_000,
        scope: "principal",
      }),
    ).toThrow(HttpPolicyConfigurationError);

    expect(HTTP_POLICY_STORE_SQL).toContain(
      "CREATE TABLE IF NOT EXISTS supacloud_http.penalty_locks",
    );
    expect(HTTP_POLICY_STORE_SQL).toContain(
      "supacloud_http.check_penalty_lockout",
    );
    expect(HTTP_POLICY_STORE_SQL).toContain(
      "supacloud_http.record_penalty_failure",
    );

    const queries: string[] = [];
    const mockDb: HttpPolicyDatabase = {
      async query(text) {
        queries.push(text.trim());
        if (text.includes("check_penalty_lockout")) {
          return [
            {
              locked: false,
              failures: 1,
              remaining_attempts: 4,
              retry_after_sec: 0,
              locked_until_ms: 0,
            },
          ];
        }
        if (text.includes("record_penalty_failure")) {
          return [
            {
              locked: true,
              failures: 5,
              remaining_attempts: 0,
              retry_after_sec: 900,
              locked_until_ms: 999_000,
            },
          ];
        }
        return [];
      },
    };
    const pgStores = createPostgresHttpPolicyStores(mockDb);
    const validDigest = "a".repeat(64);
    await expect(
      pgStores.penaltyLockoutStore.check("bad-key", 5),
    ).rejects.toThrow("SHA-256");
    expect(
      (await pgStores.penaltyLockoutStore.check(validDigest, 5))
        .remainingAttempts,
    ).toBe(4);
    expect(
      (
        await pgStores.penaltyLockoutStore.recordFailure(
          validDigest,
          5,
          60_000,
          900_000,
        )
      ).locked,
    ).toBe(true);
    await pgStores.penaltyLockoutStore.recordSuccess(validDigest);
    await pgStores.prune();
    expect(
      queries.some((q) =>
        q.includes("DELETE FROM supacloud_http.penalty_locks"),
      ),
    ).toBe(true);
  });
});

describe("Module-wide transactional & idempotent command governance", () => {
  interface MockTx {
    readonly txId: string;
    readonly bookedDatesBySku: Map<string, Set<string>>;
    readonly leadsById: Map<
      string,
      { sku: string; date: string; status: string }
    >;
  }

  function createInMemoryTransactionalLedger() {
    const committedBookedDates = new Map<string, Set<string>>();
    const committedLeads = new Map<
      string,
      { sku: string; date: string; status: string }
    >();
    const committedReceipts = new Map<string, StoredCommand>();
    const committedAudits: Array<{
      refKey: string;
      event: string;
      details: unknown;
    }> = [];
    let txSeq = 0;

    const refToKey = (ref: OperationReference) =>
      `${ref.tenantId}:${ref.actorId}:${ref.command}:${ref.operationId}`;

    const store: CommandStore<MockTx> = {
      async transaction<T>(
        run: (session: CommandStoreSession<MockTx>) => Promise<T>,
      ): Promise<T> {
        const workingDates = new Map<string, Set<string>>();
        for (const [k, v] of committedBookedDates)
          workingDates.set(k, new Set(v));
        const workingLeads = new Map(committedLeads);
        const workingReceipts = new Map(committedReceipts);
        const workingAudits = [...committedAudits];

        const tx: MockTx = {
          txId: `tx-${++txSeq}`,
          bookedDatesBySku: workingDates,
          leadsById: workingLeads,
        };

        const out = await run({
          transaction: tx,
          async lock() {},
          async read(ref) {
            return workingReceipts.get(refToKey(ref)) ?? null;
          },
          async insert(record) {
            workingReceipts.set(
              refToKey(record.receipt),
              structuredClone(record),
            );
          },
          async insertWithAudit(record, auditEntry) {
            const cloned = structuredClone(record);
            const key = refToKey(record.receipt);
            workingReceipts.set(key, cloned);
            workingAudits.push({
              refKey: key,
              event: auditEntry.event,
              details: structuredClone(auditEntry.details),
            });
            return cloned;
          },
          async confirm() {
            throw new Error("Transactional store only");
          },
          async markUnknown() {
            throw new Error("Transactional store only");
          },
          async audit(ref, event, details) {
            workingAudits.push({
              refKey: refToKey(ref),
              event,
              details: structuredClone(details),
            });
          },
          async completeAudit() {
            throw new Error("Transactional store only");
          },
        });

        // Atomic commit
        committedBookedDates.clear();
        for (const [k, v] of workingDates) committedBookedDates.set(k, v);
        committedLeads.clear();
        for (const [k, v] of workingLeads) committedLeads.set(k, v);
        committedReceipts.clear();
        for (const [k, v] of workingReceipts) committedReceipts.set(k, v);
        committedAudits.length = 0;
        committedAudits.push(...workingAudits);
        return out;
      },
    };

    return {
      store,
      committedBookedDates,
      committedLeads,
      committedReceipts,
      committedAudits,
      getTxCount: () => txSeq,
    };
  }

  test("converges handler, row-state mutations, receipt replay, and audit into one transaction across multiple module commands", async () => {
    const ledger = createInMemoryTransactionalLedger();
    let handlerExecutions = 0;

    const moduleTx = createModuleCommandGovernance<MockTx>({
      store: ledger.store,
      identity: (inv) => {
        const actor = inv.request.headers.get("x-actor");
        if (!actor) return null;
        return { tenantId: "zuzuche", actorId: actor };
      },
      permissions: (inv) => {
        const raw = inv.request.headers.get("x-perms") ?? "";
        return raw ? raw.split(",") : [];
      },
    });

    const growthModule: BunNativeCompiledModule = {
      name: "growth",
      createServices: () => ({
        growthController: {
          submitPublicLead(req: {
            body?: Record<string, unknown>;
            request?: Request;
          }) {
            handlerExecutions += 1;
            const tx = moduleTx.currentTransaction();
            if (req.request) {
              expect(moduleTx.transactionFor(req.request)).toBe(tx);
            }
            const leadId = String(req.body?.["leadId"] ?? "");
            const sku = String(req.body?.["sku"] ?? "");
            const date = String(req.body?.["bookedDate"] ?? "");
            const dates = tx.bookedDatesBySku.get(sku) ?? new Set<string>();
            if (dates.has(date)) {
              throw new ApplicationError("Wedding date already locked", {
                status: 409,
                code: "WEDDING_DATE_CONFLICT",
              });
            }
            dates.add(date);
            tx.bookedDatesBySku.set(sku, dates);
            tx.leadsById.set(leadId, { sku, date, status: "won" });
            return { leadId, txId: tx.txId, lockedDate: date };
          },
          advanceLeadStatus(req: {
            params?: Record<string, unknown>;
            body?: Record<string, unknown>;
          }) {
            const tx = moduleTx.currentTransaction();
            const id = String(req.params?.["id"] ?? "");
            const nextStatus = String(req.body?.["status"] ?? "");
            const existing = tx.leadsById.get(id);
            if (!existing) {
              throw new ApplicationError("Lead not found", {
                status: 404,
                code: "LEAD_NOT_FOUND",
              });
            }
            if (nextStatus === "explode") {
              tx.leadsById.set(id, { ...existing, status: "corrupted" });
              throw new ApplicationError("Simulated failure after write", {
                status: 422,
                code: "TRANSITION_REJECTED",
              });
            }
            tx.leadsById.set(id, { ...existing, status: nextStatus });
            return { id, status: nextStatus, txId: tx.txId };
          },
        },
      }),
      commands: [
        {
          className: "SubmitPublicLeadCommand",
          name: "lead.submit",
          transaction: "required",
          idempotency: "required",
          audit: "lead.submitted",
        },
        {
          className: "AdvanceLeadStatusCommand",
          name: "lead.advance",
          permission: "growth:write",
          transaction: "required",
          idempotency: "none",
          audit: "lead.advanced",
        },
      ],
      controllers: [
        {
          path: "/api",
          serviceKey: "growthController",
          scope: "application",
          routes: [
            {
              method: "POST",
              path: "/public/leads",
              handler: "submitPublicLead",
              command: "SubmitPublicLeadCommand",
              idempotency: "required",
              body: t.Object({
                leadId: t.String(),
                sku: t.String(),
                bookedDate: t.String(),
              }),
            },
            {
              method: "POST",
              path: "/leads/:id/status",
              handler: "advanceLeadStatus",
              command: "AdvanceLeadStatusCommand",
              params: t.Object({ id: t.String() }),
              body: t.Object({ status: t.String() }),
            },
          ],
        },
      ],
      registerRoutes(register) {
        const ctrl = this.controllers[0]!;
        register(ctrl, ctrl.routes[0]!, "/api/public/leads");
        register(ctrl, ctrl.routes[1]!, "/api/leads/:id/status");
      },
    };

    const app = createApplication({
      modules: [growthModule],
      commandGovernance: moduleTx.governance,
    });

    // 1. First public lead submission opens exactly 1 transaction for handler + receipt + audit
    const firstRes = await app.fetch(
      new Request(`${LOCAL_ORIGIN}/api/public/leads`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [IDEMPOTENCY_KEY_HEADER]: "idem-wedding-001",
        },
        body: JSON.stringify({
          leadId: "L-1",
          sku: "MAYBACH-S680",
          bookedDate: "2027-05-20",
        }),
      }),
    );
    expect(firstRes.status).toBe(200);
    expect(firstRes.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBeNull();
    const firstPayload = await firstRes.json();
    expect(firstPayload).toEqual({
      leadId: "L-1",
      txId: "tx-1",
      lockedDate: "2027-05-20",
    });
    expect(handlerExecutions).toBe(1);
    expect(ledger.getTxCount()).toBe(1);
    expect(ledger.committedReceipts.size).toBe(1);
    expect(ledger.committedAudits).toHaveLength(1);

    // 2. Retrying same Idempotency-Key + same payload replays stored receipt without re-invoking handler
    const replayRes = await app.fetch(
      new Request(`${LOCAL_ORIGIN}/api/public/leads`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [IDEMPOTENCY_KEY_HEADER]: "idem-wedding-001",
        },
        body: JSON.stringify({
          leadId: "L-1",
          sku: "MAYBACH-S680",
          bookedDate: "2027-05-20",
        }),
      }),
    );
    expect(replayRes.status).toBe(200);
    expect(replayRes.headers.get(IDEMPOTENT_REPLAY_HEADER)).toBe("true");
    expect(await replayRes.json()).toEqual(firstPayload);
    expect(handlerExecutions).toBe(1);

    // 3. Reusing same Idempotency-Key with a different payload fails with 409 COMMAND_IDEMPOTENCY_CONFLICT
    const conflictKeyRes = await app.fetch(
      new Request(`${LOCAL_ORIGIN}/api/public/leads`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [IDEMPOTENCY_KEY_HEADER]: "idem-wedding-001",
        },
        body: JSON.stringify({
          leadId: "L-2",
          sku: "MAYBACH-S680",
          bookedDate: "2027-10-01",
        }),
      }),
    );
    expect(conflictKeyRes.status).toBe(409);
    expect(((await conflictKeyRes.json()) as { code: string }).code).toBe(
      "COMMAND_IDEMPOTENCY_CONFLICT",
    );

    // 4. Different Idempotency-Key attempting to double-book 2027-05-20 fails with 409 and rolls back receipt
    const doubleBookRes = await app.fetch(
      new Request(`${LOCAL_ORIGIN}/api/public/leads`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [IDEMPOTENCY_KEY_HEADER]: "idem-wedding-002",
        },
        body: JSON.stringify({
          leadId: "L-2",
          sku: "MAYBACH-S680",
          bookedDate: "2027-05-20",
        }),
      }),
    );
    expect(doubleBookRes.status).toBe(409);
    expect(ledger.committedLeads.has("L-2")).toBe(false);
    expect(ledger.committedReceipts.size).toBe(1);

    // 5. Permission-gated non-idempotent transactional command enforces 401/403, commits on wildcard grant, and rolls back on error
    const unauthAdvance = await app.fetch(
      new Request(`${LOCAL_ORIGIN}/api/leads/L-1/status`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ status: "settled" }),
      }),
    );
    expect(unauthAdvance.status).toBe(401);

    const forbiddenAdvance = await app.fetch(
      new Request(`${LOCAL_ORIGIN}/api/leads/L-1/status`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-actor": "advisor-1",
          "x-perms": "growth:read",
        },
        body: JSON.stringify({ status: "settled" }),
      }),
    );
    expect(forbiddenAdvance.status).toBe(403);

    const rolledBackAdvance = await app.fetch(
      new Request(`${LOCAL_ORIGIN}/api/leads/L-1/status`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-actor": "advisor-1",
          "x-perms": "growth:*",
        },
        body: JSON.stringify({ status: "explode" }),
      }),
    );
    expect(rolledBackAdvance.status).toBe(422);
    expect(ledger.committedLeads.get("L-1")?.status).toBe("won");

    const okAdvance = await app.fetch(
      new Request(`${LOCAL_ORIGIN}/api/leads/L-1/status`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-actor": "advisor-1",
          "x-perms": "growth:*",
        },
        body: JSON.stringify({ status: "settled" }),
      }),
    );
    expect(okAdvance.status).toBe(200);
    expect(ledger.committedLeads.get("L-1")?.status).toBe("settled");
    expect(ledger.committedAudits).toHaveLength(2);
  });

  test("wires moduleCommandGovernance directly on createApplication with lightweight transaction runner & memory idempotency store", async () => {
    let executions = 0;
    const txLog: string[] = [];

    const mod: BunNativeCompiledModule = {
      name: "orders",
      createServices: () => ({
        orderController: {
          async createOrder(req: { body?: Record<string, unknown> }) {
            executions += 1;
            await Bun.sleep(10);
            return {
              orderNo: `ORD-${executions}`,
              sku: String(req.body?.["sku"] ?? ""),
            };
          },
        },
      }),
      commands: [
        {
          className: "CreateOrderCommand",
          name: "order.create",
          transaction: "required",
          idempotency: "required",
        },
      ],
      controllers: [
        {
          path: "/orders",
          serviceKey: "orderController",
          scope: "application",
          routes: [
            {
              method: "POST",
              path: "/",
              handler: "createOrder",
              command: "CreateOrderCommand",
              idempotency: "required",
              body: t.Object({ sku: t.String() }),
            },
          ],
        },
      ],
      registerRoutes(register) {
        const ctrl = this.controllers[0]!;
        register(ctrl, ctrl.routes[0]!, "/orders");
      },
    };

    const app = createApplication({
      modules: [mod],
      moduleCommandGovernance: {
        identity: () => ({ tenantId: "t1", actorId: "u1" }),
        permissions: () => ["*"],
        idempotencyStore: createMemoryCommandIdempotencyStore(),
        transaction: async (run) => {
          txLog.push("begin");
          const res = await run({ tx: true });
          txLog.push("commit");
          return res;
        },
      },
    });

    const buildOrderReq = () =>
      new Request(`${LOCAL_ORIGIN}/orders`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          [IDEMPOTENCY_KEY_HEADER]: "concurrent-idem-key",
        },
        body: JSON.stringify({ sku: "PLATE-888" }),
      });

    // Fire two concurrent requests with identical Idempotency-Key -> serialized so handler runs only once
    const [r1, r2] = await Promise.all([
      app.fetch(buildOrderReq()),
      app.fetch(buildOrderReq()),
    ]);
    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    const [b1, b2] = await Promise.all([r1.json(), r2.json()]);
    expect(b1).toEqual({ orderNo: "ORD-1", sku: "PLATE-888" });
    expect(b2).toEqual(b1);
    expect(executions).toBe(1);
    expect([
      r1.headers.get(IDEMPOTENT_REPLAY_HEADER),
      r2.headers.get(IDEMPOTENT_REPLAY_HEADER),
    ]).toContain("true");

    // Rejects specifying both commandGovernance and moduleCommandGovernance simultaneously
    expect(() =>
      createApplication({
        modules: [mod],
        commandGovernance: { authorize: () => {} },
        moduleCommandGovernance: {
          identity: () => ({ tenantId: "t1", actorId: "u1" }),
          permissions: () => [],
        },
      }),
    ).toThrow("Configure either commandGovernance or moduleCommandGovernance");
  });
});
