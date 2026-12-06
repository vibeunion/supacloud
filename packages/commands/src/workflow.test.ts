import { expect, test } from "bun:test";
import {
  createInMemoryWorkflowCheckpointStore,
  createWorkflowRunner,
  defineDurableWorkflow,
} from "./workflow";

test("Durable Saga workflow skips completed checkpoints, waits for external signals, and compensates in reverse order", async () => {
  const trace: string[] = [];
  let failShipping = true;

  const checkoutWorkflow = defineDurableWorkflow<{ orderId: string }>({
    name: "order.checkout",
    steps: [
      {
        name: "reserve_inventory",
        async run(ctx) {
          trace.push(`run:reserve:${ctx.idempotencyKey}`);
          return { reservationId: `res-${ctx.input.orderId}` };
        },
        async compensate(out) {
          const rec = out as { reservationId: string };
          trace.push(`comp:reserve:${rec.reservationId}`);
        },
      },
      {
        name: "charge_card",
        async run(ctx) {
          trace.push(`run:charge:${ctx.idempotencyKey}`);
          return { chargeId: "chg-1" };
        },
        async compensate(out) {
          const rec = out as { chargeId: string };
          trace.push(`comp:charge:${rec.chargeId}`);
        },
      },
      {
        name: "wait_manual_review",
        waitForEvent: "review.approved",
        async run(ctx) {
          trace.push(`run:review:${String(ctx.receivedEvents["review.approved"])}`);
          return { reviewer: ctx.receivedEvents["review.approved"] };
        },
      },
      {
        name: "dispatch_shipping",
        async run() {
          if (failShipping) throw new Error("Carrier API down");
          return { tracking: "trk-99" };
        },
      },
    ],
  });

  const store = createInMemoryWorkflowCheckpointStore();
  const runner = createWorkflowRunner({ definition: checkoutWorkflow, store });

  const paused = await runner.startOrResume({ runId: "run-1", input: { orderId: "ord-1" } });
  expect(paused.status).toBe("waiting_for_event");
  expect(paused.waitingForEvent).toBe("review.approved");

  // Re-running startOrResume while waiting does not re-execute completed steps
  const stillPaused = await runner.startOrResume({ runId: "run-1", input: { orderId: "ord-1" } });
  expect(stillPaused.status).toBe("waiting_for_event");
  expect(trace.filter((x) => x.startsWith("run:reserve:"))).toHaveLength(1);

  // Signal event -> completes review, fails shipping, runs reverse Saga compensations
  const compensated = await runner.signal({
    runId: "run-1",
    eventName: "review.approved",
    payload: "alice",
  });
  expect(compensated.status).toBe("compensated");
  expect(compensated.compensatedSteps).toEqual(["charge_card", "reserve_inventory"]);
  expect(trace.slice(-2)).toEqual(["comp:charge:chg-1", "comp:reserve:res-ord-1"]);

  // Happy path run
  failShipping = false;
  const happyRunner = createWorkflowRunner({ definition: checkoutWorkflow });
  const w = await happyRunner.startOrResume({ runId: "run-2", input: { orderId: "ord-2" } });
  expect(w.status).toBe("waiting_for_event");
  const done = await happyRunner.signal({ runId: "run-2", eventName: "review.approved", payload: "bob" });
  expect(done.status).toBe("completed");
  expect(done.outputs["dispatch_shipping"]).toEqual({ tracking: "trk-99" });
});
