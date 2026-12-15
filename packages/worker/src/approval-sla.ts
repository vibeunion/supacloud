import { stableJobKey } from "./job-policy.js";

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

  const emittedKeys = new Set<string>();
  const nowFn = options.clock ?? (() => new Date());

  return {
    async sweepOnce(): Promise<ApprovalSlaSweepResult<TState, TEvent>> {
      const nowMs = nowFn().getTime();
      const instances = await options.listActiveInstances();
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
