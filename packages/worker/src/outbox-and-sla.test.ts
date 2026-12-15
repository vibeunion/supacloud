import { describe, expect, test } from "bun:test";
import {
  createApprovalSlaSweeper,
  createMemoryOutboxRelayStore,
  createOutboxRelayEngine,
  type ApprovalSlaEscalationAction,
  type SupacloudOutboxEventRow,
  type WorkerApprovalWorkflowDefinition,
} from "./index.js";

describe("@supacloud/worker Outbox Relay & Approval SLA Sweeper", () => {
  test("OutboxRelayEngine retries with exponential backoff, moves exhausted events to DLQ, and replays DLQ cleanly", async () => {
    let nowMs = Date.parse("2026-12-15T04:00:00.000Z");
    const sampleEvent: SupacloudOutboxEventRow = {
      id: "101",
      queue_name: "expense_events",
      event_type: "expense_claims.insert",
      source_table: "public.expense_claims",
      record_pk: "exp_101",
      tenant_id: "tenant_1",
      actor_id: "user_1",
      created_at: "2026-12-15T03:59:50.000Z",
      payload: {
        specversion: "1.0",
        type: "expense_claims.insert",
        source: "public.expense_claims",
        subject: "exp_101",
        data: { id: "exp_101", title: "Hotel", payee_email: "[REDACTED]" },
      },
    };

    const store = createMemoryOutboxRelayStore([sampleEvent]);
    let failDeliveries = true;
    const deliveredKeys: string[] = [];

    const relay = createOutboxRelayEngine({
      store,
      maxAttempts: 3,
      retryPolicy: { baseDelaySeconds: 10, maxDelaySeconds: 60 },
      clock: () => new Date(nowMs),
      handlers: {
        "expense_claims.insert": async (_ev, meta) => {
          if (failDeliveries) {
            throw new Error("Webhook 503 Service Unavailable");
          }
          deliveredKeys.push(meta.idempotencyKey);
        },
      },
    });

    // Attempt 1 -> fails, schedules retry (+10s)
    const r1 = await relay.pumpOnce();
    expect(r1).toEqual({ claimed: 1, delivered: 0, retried: 1, deadLettered: 0 });

    // Immediate pump before backoff window claims 0 items
    const rTooEarly = await relay.pumpOnce();
    expect(rTooEarly.claimed).toBe(0);

    // Advance clock +15s -> Attempt 2 fails (+20s)
    nowMs += 15_000;
    const r2 = await relay.pumpOnce();
    expect(r2).toEqual({ claimed: 1, delivered: 0, retried: 1, deadLettered: 0 });

    // Advance clock +25s -> Attempt 3 fails -> exhausted (maxAttempts=3) -> transitions to DLQ
    nowMs += 25_000;
    const r3 = await relay.pumpOnce();
    expect(r3).toEqual({ claimed: 1, delivered: 0, retried: 0, deadLettered: 1 });
    expect(store.inspectDeliveries()[0]?.status).toBe("dlq");
    expect(store.inspectDeliveries()[0]?.lastError).toContain("Webhook 503");

    // Downstream webhook recovers -> replay DLQ -> pump delivers cleanly!
    failDeliveries = false;
    const replayed = await relay.replayDeadLetters();
    expect(replayed).toBe(1);
    expect(store.inspectDeliveries()[0]?.status).toBe("pending");

    const r4 = await relay.pumpOnce();
    expect(r4).toEqual({ claimed: 1, delivered: 1, retried: 0, deadLettered: 0 });
    expect(store.inspectDeliveries()[0]?.status).toBe("delivered");
    expect(deliveredKeys).toEqual(["supacloud-outbox:expense_events:101"]);
  });

  test("ApprovalSlaSweeper detects overdue active approval instances and escalates idempotently per state/version", async () => {
    type ExpenseState = "draft" | "manager_review" | "director_escalation" | "approved" | "rejected";
    type ExpenseEvent = "SUBMIT" | "APPROVE" | "REJECT" | "SLA_ESCALATE";

    const workflow: WorkerApprovalWorkflowDefinition<ExpenseState, ExpenseEvent> = {
      key: "expense-claim-approval",
      version: "v1",
      initial: "draft",
      states: ["draft", "manager_review", "director_escalation", "approved", "rejected"],
      terminal: ["approved", "rejected"],
      transitions: [
        { from: "draft", event: "SUBMIT", to: "manager_review", guard: "allow" },
        { from: "manager_review", event: "APPROVE", to: "approved", guard: "isManager" },
        { from: "manager_review", event: "REJECT", to: "rejected", guard: "isManager" },
        { from: "manager_review", event: "SLA_ESCALATE", to: "director_escalation", guard: "allow" },
        { from: "director_escalation", event: "APPROVE", to: "approved", guard: "isDirector" },
      ],
    };

    const escalated: ApprovalSlaEscalationAction<ExpenseState, ExpenseEvent>[] = [];
    const sweeper = createApprovalSlaSweeper({
      workflow,
      slaPolicies: [
        {
          state: "manager_review",
          slaHours: 24,
          escalationEvent: "SLA_ESCALATE",
          escalationRole: "finance_director",
        },
      ],
      clock: () => new Date("2026-12-15T12:00:00.000Z"),
      listActiveInstances: async () => [
        {
          definitionKey: "expense-claim-approval",
          definitionVersion: "v1",
          tenantId: "tenant_1",
          entityId: "exp_overdue",
          state: "manager_review",
          rowVersion: 2,
          enteredStateAtIso: "2026-12-14T08:00:00.000Z", // 28h ago (> 24h SLA)
        },
        {
          definitionKey: "expense-claim-approval",
          definitionVersion: "v1",
          tenantId: "tenant_1",
          entityId: "exp_fresh",
          state: "manager_review",
          rowVersion: 1,
          enteredStateAtIso: "2026-12-15T06:00:00.000Z", // 6h ago (< 24h SLA)
        },
        {
          definitionKey: "expense-claim-approval",
          definitionVersion: "v1",
          tenantId: "tenant_1",
          entityId: "exp_done",
          state: "approved",
          rowVersion: 3,
          enteredStateAtIso: "2026-12-10T00:00:00.000Z",
        },
      ],
      onEscalate: async (action) => {
        escalated.push(action);
      },
    });

    const firstSweep = await sweeper.sweepOnce();
    expect(firstSweep.scanned).toBe(3);
    expect(firstSweep.overdue).toBe(1);
    expect(firstSweep.skippedTerminal).toBe(1);
    expect(escalated[0]?.entityId).toBe("exp_overdue");
    expect(escalated[0]?.targetState).toBe("director_escalation");
    expect(escalated[0]?.escalationRole).toBe("finance_director");

    // Re-running before rowVersion advances skips duplicate escalation
    const secondSweep = await sweeper.sweepOnce();
    expect(secondSweep.overdue).toBe(0);
    expect(secondSweep.skippedAlreadyEscalated).toBe(1);
  });
});
