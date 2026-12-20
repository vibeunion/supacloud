import { stableJobKey } from "./job-policy.js";
import {
  evaluateNativeApprovalSlaSweep,
  type NativeSupervisorClientConfig,
} from "./native.js";

/** Structural mirror of `GeneratedApprovalDefinition` emitted by `@supacloud/compiler`. */
export interface WorkerApprovalWorkflowDefinition<
  TState extends string = string,
  TEvent extends string = string,
> {
  readonly key: string;
  readonly version: string;
  readonly initial: TState;
  readonly states: readonly TState[];
  readonly terminal: readonly TState[];
  readonly transitions: readonly {
    readonly from: TState;
    readonly event: TEvent;
    readonly to: TState;
    readonly guard: string;
  }[];
}

export interface ApprovalStateSlaPolicy<
  TState extends string = string,
  TEvent extends string = string,
> {
  readonly state: TState;
  readonly slaHours: number;
  readonly escalationEvent?: TEvent;
  readonly escalationRole: string;
}

export interface ActiveApprovalInstanceRecord<TState extends string = string> {
  readonly definitionKey: string;
  readonly definitionVersion: string;
  readonly tenantId: string;
  readonly entityId: string;
  readonly state: TState;
  readonly rowVersion: number;
  readonly enteredStateAtIso: string;
}

export interface ApprovalSlaEscalationAction<
  TState extends string = string,
  TEvent extends string = string,
> {
  readonly idempotencyKey: string;
  readonly definitionKey: string;
  readonly tenantId: string;
  readonly entityId: string;
  readonly fromState: TState;
  readonly targetState: TState | null;
  readonly escalationEvent: TEvent | null;
  readonly escalationRole: string;
  readonly overdueMs: number;
  readonly expectedRowVersion: number;
}

export interface ApprovalSlaSweepResult<
  TState extends string = string,
  TEvent extends string = string,
> {
  readonly scanned: number;
  readonly overdue: number;
  readonly skippedTerminal: number;
  readonly skippedAlreadyEscalated: number;
  readonly actions: readonly ApprovalSlaEscalationAction<TState, TEvent>[];
}

export interface CreateApprovalSlaSweeperOptions<
  TState extends string = string,
  TEvent extends string = string,
> {
  readonly workflow: WorkerApprovalWorkflowDefinition<TState, TEvent>;
  readonly slaPolicies: readonly ApprovalStateSlaPolicy<TState, TEvent>[];
  readonly listActiveInstances: () => Promise<readonly ActiveApprovalInstanceRecord<TState>[]>;
  readonly onEscalate?: (action: ApprovalSlaEscalationAction<TState, TEvent>) => Promise<void>;
  readonly clock?: () => Date;
  /** Optional Rust `supacloud-worker-supervisor` offload for SLA deadline & transition evaluation. */
  readonly nativeSupervisor?: NativeSupervisorClientConfig;
}

export interface ApprovalSlaSweeper<
  TState extends string = string,
  TEvent extends string = string,
> {
  sweepOnce(): Promise<ApprovalSlaSweepResult<TState, TEvent>>;
}

export function createApprovalSlaSweeper<
  TState extends string = string,
  TEvent extends string = string,
>(
  options: CreateApprovalSlaSweeperOptions<TState, TEvent>,
): ApprovalSlaSweeper<TState, TEvent> {
  const terminalStates = new Set<string>(options.workflow.terminal);
  const policyByState = new Map<TState, ApprovalStateSlaPolicy<TState, TEvent>>();
  for (const pol of options.slaPolicies) {
    if (!Number.isFinite(pol.slaHours) || pol.slaHours <= 0) {
      throw new Error(`Invalid slaHours for state ${pol.state}: must be > 0`);
    }
    policyByState.set(pol.state, pol);
  }

  const stateByName = new Map<string, TState>();
  for (const st of options.workflow.states) stateByName.set(st, st);
  for (const st of options.workflow.terminal) stateByName.set(st, st);
  for (const tr of options.workflow.transitions) {
    stateByName.set(tr.from, tr.from);
    stateByName.set(tr.to, tr.to);
  }
  for (const pol of options.slaPolicies) stateByName.set(pol.state, pol.state);

  const eventByName = new Map<string, TEvent>();
  for (const tr of options.workflow.transitions) eventByName.set(tr.event, tr.event);
  for (const pol of options.slaPolicies) {
    if (pol.escalationEvent !== undefined) {
      eventByName.set(pol.escalationEvent, pol.escalationEvent);
    }
  }

  const emittedKeys = new Set<string>();
  const nowFn = options.clock ?? (() => new Date());

  return {
    async sweepOnce(): Promise<ApprovalSlaSweepResult<TState, TEvent>> {
      const now = nowFn();
      const nowMs = now.getTime();
      const instances = await options.listActiveInstances();

      if (options.nativeSupervisor) {
        const evaluated = await evaluateNativeApprovalSlaSweep(options.nativeSupervisor, {
          nowIso: now.toISOString(),
          workflow: {
            key: options.workflow.key,
            terminal: [...options.workflow.terminal],
            transitions: options.workflow.transitions.map((t) => ({
              from: t.from,
              event: t.event,
              to: t.to,
            })),
          },
          slaPolicies: options.slaPolicies.map((pol) => ({
            state: pol.state,
            slaHours: pol.slaHours,
            escalationRole: pol.escalationRole,
            ...(pol.escalationEvent !== undefined
              ? { escalationEvent: pol.escalationEvent }
              : {}),
          })),
          alreadyEscalatedKeys: [...emittedKeys],
          instances: instances.map((inst) => ({
            definitionKey: inst.definitionKey,
            tenantId: inst.tenantId,
            entityId: inst.entityId,
            state: inst.state,
            rowVersion: inst.rowVersion,
            enteredStateAtIso: inst.enteredStateAtIso,
          })),
        });

        const mappedActions: ApprovalSlaEscalationAction<TState, TEvent>[] = [];
        for (const wire of evaluated.actions) {
          const fromState = stateByName.get(wire.fromState);
          if (fromState === undefined) {
            throw new Error("NATIVE_EXECUTION_FAILED");
          }
          const targetState =
            wire.targetState === null ? null : (stateByName.get(wire.targetState) ?? null);
          const escalationEvent =
            wire.escalationEvent === null
              ? null
              : (eventByName.get(wire.escalationEvent) ?? null);
          const action: ApprovalSlaEscalationAction<TState, TEvent> = {
            idempotencyKey: wire.idempotencyKey,
            definitionKey: wire.definitionKey,
            tenantId: wire.tenantId,
            entityId: wire.entityId,
            fromState,
            targetState,
            escalationEvent,
            escalationRole: wire.escalationRole,
            overdueMs: wire.overdueMs,
            expectedRowVersion: wire.expectedRowVersion,
          };
          if (options.onEscalate) {
            await options.onEscalate(action);
          }
          emittedKeys.add(action.idempotencyKey);
          mappedActions.push(action);
        }

        return {
          scanned: evaluated.scanned,
          overdue: mappedActions.length,
          skippedTerminal: evaluated.skippedTerminal,
          skippedAlreadyEscalated: evaluated.skippedAlreadyEscalated,
          actions: mappedActions,
        };
      }
      let skippedTerminal = 0;
      let skippedAlreadyEscalated = 0;
      const actions: ApprovalSlaEscalationAction<TState, TEvent>[] = [];

      for (const inst of instances) {
        if (inst.definitionKey !== options.workflow.key) continue;
        if (terminalStates.has(inst.state)) {
          skippedTerminal += 1;
          continue;
        }
        const sla = policyByState.get(inst.state);
        if (!sla) continue;

        const enteredMs = Date.parse(inst.enteredStateAtIso);
        if (!Number.isFinite(enteredMs)) continue;

        const deadlineMs = enteredMs + sla.slaHours * 3_600_000;
        if (nowMs < deadlineMs) continue;

        const idempotencyKey = stableJobKey(
          "approval-sla",
          [
            inst.definitionKey,
            inst.tenantId,
            inst.entityId,
            inst.state,
            String(inst.rowVersion),
          ].join(":"),
        );
        if (emittedKeys.has(idempotencyKey)) {
          skippedAlreadyEscalated += 1;
          continue;
        }

        const matchedEdge = sla.escalationEvent
          ? options.workflow.transitions.find(
              (t) => t.from === inst.state && t.event === sla.escalationEvent,
            )
          : undefined;

        const action: ApprovalSlaEscalationAction<TState, TEvent> = {
          idempotencyKey,
          definitionKey: inst.definitionKey,
          tenantId: inst.tenantId,
          entityId: inst.entityId,
          fromState: inst.state,
          targetState: matchedEdge ? matchedEdge.to : null,
          escalationEvent: sla.escalationEvent ?? null,
          escalationRole: sla.escalationRole,
          overdueMs: nowMs - deadlineMs,
          expectedRowVersion: inst.rowVersion,
        };

        if (options.onEscalate) {
          await options.onEscalate(action);
        }
        emittedKeys.add(idempotencyKey);
        actions.push(action);
      }

      return {
        scanned: instances.length,
        overdue: actions.length,
        skippedTerminal,
        skippedAlreadyEscalated,
        actions,
      };
    },
  };
}
