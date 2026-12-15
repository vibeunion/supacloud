import {
  createApprovalModel,
  type ApprovalDefinition,
  type ApprovalEvaluation,
  type ApprovalGuard,
  type GuardDecision,
} from "./index.js";

/**
 * Structural mirror of `GeneratedApprovalDefinition` emitted into `generated/approvals.ts`
 * by `@supacloud/compiler` from `@@meta("supacloud:approval", ...)`.
 */
export interface CompilerGeneratedApprovalTransition<
  State extends string = string,
  Event extends string = string,
> {
  readonly from: State;
  readonly event: Event;
  readonly to: State;
  readonly guard: string;
}

export interface CompilerGeneratedApprovalDefinition<
  State extends string = string,
  Event extends string = string,
> {
  readonly key: string;
  readonly version: string;
  readonly initial: State;
  readonly states: readonly State[];
  readonly terminal: readonly State[];
  readonly transitions: readonly CompilerGeneratedApprovalTransition<State, Event>[];
}

export interface RoleBasedApprovalContext {
  readonly roles: readonly string[];
  readonly permissions?: readonly string[];
  readonly approvalsCount?: number;
  readonly ownerId?: string;
  readonly amount?: number;
  readonly attributes?: Readonly<Record<string, string | number | boolean | null>>;
}

export interface GuardPolicySpec {
  readonly anyOfRoles?: readonly string[];
  readonly requiredPermission?: string;
  readonly minApprovalsCount?: number;
  readonly forbidSelfApproval?: boolean;
  readonly maxAmount?: number;
  readonly custom?: (
    context: Readonly<RoleBasedApprovalContext>,
    scope: { readonly tenantId: string; readonly entityId: string; readonly actorId: string; readonly state: string; readonly event: string },
  ) => GuardDecision;
}

/**
 * Builds synchronous, pure, TypeBox-safe `ApprovalGuard` functions from declarative role/quorum
 * policies so applications consuming `generated/approvals.ts` require zero domain-coupled glue.
 */
export function createRoleBasedApprovalGuards(
  policies: Readonly<Record<string, GuardPolicySpec | "allow">>,
): Readonly<Record<string, ApprovalGuard<RoleBasedApprovalContext>>> {
  const registry: Record<string, ApprovalGuard<RoleBasedApprovalContext>> = {};

  for (const [guardName, spec] of Object.entries(policies)) {
    if (spec === "allow") {
      registry[guardName] = (): GuardDecision => ({ allowed: true });
      continue;
    }

    registry[guardName] = (context, scope): GuardDecision => {
      if (spec.forbidSelfApproval && context.ownerId && context.ownerId === scope.actorId) {
        return { allowed: false, reason: `Self-approval is forbidden for guard ${guardName}` };
      }
      if (spec.anyOfRoles && spec.anyOfRoles.length > 0) {
        const actorRoles = new Set(context.roles);
        const matched = spec.anyOfRoles.some((r) => actorRoles.has(r));
        if (!matched) {
          return {
            allowed: false,
            reason: `Actor lacks required role (${spec.anyOfRoles.join(" | ")})`,
          };
        }
      }
      if (spec.requiredPermission) {
        const perms = new Set(context.permissions ?? []);
        if (!perms.has(spec.requiredPermission)) {
          return {
            allowed: false,
            reason: `Actor lacks required permission (${spec.requiredPermission})`,
          };
        }
      }
      if (spec.minApprovalsCount !== undefined) {
        const count = context.approvalsCount ?? 0;
        if (count < spec.minApprovalsCount) {
          return {
            allowed: false,
            reason: `Quorum not met (${count}/${spec.minApprovalsCount})`,
          };
        }
      }
      if (spec.maxAmount !== undefined && context.amount !== undefined && context.amount > spec.maxAmount) {
        return {
          allowed: false,
          reason: `Amount exceeds threshold (${spec.maxAmount}) for guard ${guardName}`,
        };
      }
      if (spec.custom) {
        return spec.custom(context, {
          tenantId: scope.snapshot.tenantId,
          entityId: scope.snapshot.entityId,
          actorId: scope.actorId,
          state: scope.snapshot.state,
          event: scope.event,
        });
      }
      return { allowed: true };
    };
  }

  return Object.freeze(registry);
}

export interface GeneratedApprovalRuntimeModel<
  State extends string = string,
  Event extends string = string,
  Context = RoleBasedApprovalContext,
> {
  readonly definition: Readonly<ApprovalDefinition<State, Event>>;
  readonly evaluate: ReturnType<typeof createApprovalModel<State, Event, Context>>["evaluate"];
  evaluateFlat(input: {
    readonly tenantId: string;
    readonly entityId: string;
    readonly state: State;
    readonly rowVersion: number;
    readonly expectedRowVersion: number;
    readonly requestId: string;
    readonly actorId: string;
    readonly event: Event;
    readonly context: Readonly<Context>;
  }): ApprovalEvaluation<State>;
}

/**
 * Compiles a Round-3 `GeneratedApprovalDefinition` (`generated/approvals.ts`) directly into
 * a validated XState-backed `@supacloud/approval` model.
 */
export function createApprovalModelFromGenerated<
  State extends string,
  Event extends string,
  Context = RoleBasedApprovalContext,
>(
  generated: CompilerGeneratedApprovalDefinition<State, Event>,
  guards: Readonly<Record<string, ApprovalGuard<Context>>>,
): GeneratedApprovalRuntimeModel<State, Event, Context> {
  const model = createApprovalModel<State, Event, Context>(generated, guards);

  return Object.freeze({
    definition: model.definition,
    evaluate: model.evaluate,
    evaluateFlat(input: {
      readonly tenantId: string;
      readonly entityId: string;
      readonly state: State;
      readonly rowVersion: number;
      readonly expectedRowVersion: number;
      readonly requestId: string;
      readonly actorId: string;
      readonly event: Event;
      readonly context: Readonly<Context>;
    }): ApprovalEvaluation<State> {
      return model.evaluate({
        snapshot: {
          definitionKey: model.definition.key,
          definitionVersion: model.definition.version,
          tenantId: input.tenantId,
          entityId: input.entityId,
          state: input.state,
          rowVersion: input.rowVersion,
        },
        expectedRowVersion: input.expectedRowVersion,
        requestId: input.requestId,
        actorId: input.actorId,
        event: input.event,
        context: input.context,
      });
    },
  });
}

/**
 * Batch-compiles `GENERATED_APPROVAL_DEFINITIONS` into a frozen model dictionary keyed by ZModel name.
 */
export function compileGeneratedApprovalCatalog<Context = RoleBasedApprovalContext>(
  definitions: Readonly<Record<string, CompilerGeneratedApprovalDefinition<string, string>>>,
  guardsByModel: Readonly<Record<string, Readonly<Record<string, ApprovalGuard<Context>>>>>,
): Readonly<Record<string, GeneratedApprovalRuntimeModel<string, string, Context>>> {
  const catalog: Record<string, GeneratedApprovalRuntimeModel<string, string, Context>> = {};
  for (const [modelName, def] of Object.entries(definitions)) {
    const guards = guardsByModel[modelName];
    if (!guards) {
      throw new Error(`Missing approval guards configuration for model: ${modelName}`);
    }
    catalog[modelName] = createApprovalModelFromGenerated(def, guards);
  }
  return Object.freeze(catalog);
}
