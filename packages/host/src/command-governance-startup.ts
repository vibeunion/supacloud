import {
  BunNativeApplicationError,
  createBunNativeApplication as createRawBunNativeApplication,
  type BunNativeApplication,
  type BunNativeApplicationOptions,
  type BunNativeCommandExecutor,
  type BunNativeCommandGovernance,
  type BunNativeCompiledModule,
} from "./bun-native.js";
import { createModuleCommandGovernance } from "./module-command-governance.js";

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveEffectiveCommandGovernance<RequestContext>(
  options: BunNativeApplicationOptions<RequestContext>,
): BunNativeCommandGovernance | undefined {
  if (options.commandGovernance !== undefined && options.moduleCommandGovernance !== undefined) {
    throw new BunNativeApplicationError(
      "Configure either commandGovernance or moduleCommandGovernance, never both",
      { code: "COMMAND_GOVERNANCE_CONFLICT" },
    );
  }
  if (options.moduleCommandGovernance !== undefined) {
    try {
      return createModuleCommandGovernance(
        options.moduleCommandGovernance,
      ).governance as BunNativeCommandGovernance;
    } catch (error) {
      if (error instanceof BunNativeApplicationError) throw error;
      throw new BunNativeApplicationError(
        error instanceof Error ? error.message : "Invalid moduleCommandGovernance configuration",
        { code: "COMMAND_GOVERNANCE_UNCONFIGURED" },
      );
    }
  }
  return options.commandGovernance;
}

function validNativeCommandBranchSelector(value: string): boolean {
  return /^(?:[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*===\s*(["'])(.*)\1$/u.test(value);
}

export function assertNativeCommandGovernanceReady(
  compiled: BunNativeCompiledModule,
  governance: BunNativeCommandGovernance | undefined,
  executor: BunNativeCommandExecutor | undefined,
): void {
  const declaredCommands = compiled.commands ?? [];
  const hasRouteCommands = compiled.controllers.some((c) => c.routes.some((r) => r.command !== undefined));
  if (declaredCommands.length === 0 && !hasRouteCommands) return;
  if (executor !== undefined && typeof executor !== "function") {
    throw new BunNativeApplicationError(`Module "${compiled.name}" has no callable command executor`, {
      code: "COMMAND_EXECUTOR_UNCONFIGURED",
    });
  }
  if (!governance && !executor) {
    throw new BunNativeApplicationError(`Module "${compiled.name}" has commands but no commandGovernance`, {
      code: "COMMAND_GOVERNANCE_UNCONFIGURED",
    });
  }
  if (!governance || declaredCommands.length === 0) return;
  if (typeof governance.authorize !== "function") {
    throw new BunNativeApplicationError(`Module "${compiled.name}" has no authorization adapter`, {
      code: "COMMAND_AUTHORIZATION_UNCONFIGURED",
    });
  }
  for (const command of declaredCommands) {
    if (
      command.branchesFallback !== undefined
      && command.branchesFallback !== "reject"
      && command.branchesFallback !== "command"
    ) {
      throw new BunNativeApplicationError(`Command "${command.name}" has an invalid branches fallback`, {
        code: "COMMAND_BRANCH_FALLBACK_INVALID",
      });
    }
    if (command.rpc !== undefined && command.branches !== undefined) {
      throw new BunNativeApplicationError(`Command "${command.name}" declares both rpc and branches`, {
        code: "COMMAND_BRANCHES_CONFLICT",
      });
    }
    for (const branch of command.branches ?? []) {
      if (!validNativeCommandBranchSelector(branch.when)) {
        throw new BunNativeApplicationError(`Command "${command.name}" has an invalid branch selector`, {
          code: "COMMAND_BRANCH_SELECTOR_INVALID",
        });
      }
      const rpcMap = governance.rpc ?? {};
      const adapter = Object.hasOwn(rpcMap, branch.rpc) ? rpcMap[branch.rpc] : undefined;
      if (!adapter || typeof adapter.execute !== "function" || !isPlainRecord(adapter.capabilities)) {
        throw new BunNativeApplicationError(
          `Command "${command.name}" branch "${branch.when}" has no RPC governance adapter`,
          { code: "COMMAND_RPC_UNCONFIGURED" },
        );
      }
      if (branch.audit && adapter.capabilities["audit"] !== true) {
        throw new BunNativeApplicationError(
          `Command "${command.name}" branch "${branch.when}" has no audit capability`,
          { code: "COMMAND_AUDIT_UNCONFIGURED" },
        );
      }
      if (branch.idempotency === "required" && adapter.capabilities["idempotency"] !== true) {
        throw new BunNativeApplicationError(
          `Command "${command.name}" branch "${branch.when}" has no idempotency capability`,
          { code: "COMMAND_IDEMPOTENCY_UNCONFIGURED" },
        );
      }
      if (branch.transaction === "required" && adapter.capabilities["transaction"] !== true) {
        throw new BunNativeApplicationError(
          `Command "${command.name}" branch "${branch.when}" has no transaction capability`,
          { code: "COMMAND_TRANSACTION_UNCONFIGURED" },
        );
      }
      if (
        branch.boundary === "external"
        && (branch.transaction === "required" || adapter.capabilities["transaction"] === true)
      ) {
        throw new BunNativeApplicationError(
          `Command "${command.name}" branch "${branch.when}" claims an external transaction`,
          { code: "COMMAND_EXTERNAL_TRANSACTION" },
        );
      }
    }
    if (
      command.audit
      && command.rpc === undefined
      && (typeof governance.audit?.succeeded !== "function" || typeof governance.audit?.failed !== "function")
    ) {
      throw new BunNativeApplicationError(`Command "${command.name}" has no audit adapter`, {
        code: "COMMAND_AUDIT_UNCONFIGURED",
      });
    }
    if (command.idempotency === "required" && typeof governance.idempotency !== "function" && command.rpc === undefined) {
      throw new BunNativeApplicationError(`Command "${command.name}" has no idempotency adapter`, {
        code: "COMMAND_IDEMPOTENCY_UNCONFIGURED",
      });
    }
    if (command.transaction === "required" && typeof governance.transaction !== "function" && command.rpc === undefined) {
      throw new BunNativeApplicationError(`Command "${command.name}" has no transaction adapter`, {
        code: "COMMAND_TRANSACTION_UNCONFIGURED",
      });
    }
    if (command.rpc !== undefined) {
      const rpcMap = governance.rpc ?? {};
      const adapter = Object.hasOwn(rpcMap, command.rpc) ? rpcMap[command.rpc] : undefined;
      if (!adapter || typeof adapter.execute !== "function" || !isPlainRecord(adapter.capabilities)) {
        throw new BunNativeApplicationError(`Command "${command.name}" has no RPC governance adapter`, {
          code: "COMMAND_RPC_UNCONFIGURED",
        });
      }
      if (command.audit && adapter.capabilities["audit"] !== true) {
        throw new BunNativeApplicationError(`Command "${command.name}" RPC adapter has no audit capability`, {
          code: "COMMAND_AUDIT_UNCONFIGURED",
        });
      }
      if (command.idempotency === "required" && adapter.capabilities["idempotency"] !== true) {
        throw new BunNativeApplicationError(`Command "${command.name}" RPC adapter has no idempotency capability`, {
          code: "COMMAND_IDEMPOTENCY_UNCONFIGURED",
        });
      }
      if (command.transaction === "required" && adapter.capabilities["transaction"] !== true) {
        throw new BunNativeApplicationError(`Command "${command.name}" RPC adapter has no transaction capability`, {
          code: "COMMAND_TRANSACTION_UNCONFIGURED",
        });
      }
    }
  }
}

export function assertNativeProductionReady<RequestContext = unknown>(
  options: BunNativeApplicationOptions<RequestContext> = {},
): void {
  const resolvedCommandGovernance = resolveEffectiveCommandGovernance(options);
  if (options.authorizeRoute !== undefined && typeof options.authorizeRoute !== "function") {
    throw new BunNativeApplicationError("Application authorizeRoute must be a callable function", {
      code: "ROUTE_AUTHORIZATION_UNCONFIGURED",
    });
  }
  if (options.jobExecutor !== undefined && typeof options.jobExecutor !== "function") {
    throw new BunNativeApplicationError("Application jobExecutor must be a callable function", {
      code: "JOB_EXECUTOR_UNCONFIGURED",
    });
  }
  for (const compiled of options.modules ?? []) {
    assertNativeCommandGovernanceReady(compiled, resolvedCommandGovernance, options.commandExecutor);
    if (compiled.controllers.some((c) => c.routes.length > 0) && typeof compiled.registerRoutes !== "function") {
      throw new BunNativeApplicationError(
        `Module "${compiled.name}" has HTTP routes without compiled static registerRoutes`,
        { code: "COMPILED_ROUTE_REGISTRATION_REQUIRED" },
      );
    }
    for (const controller of compiled.controllers) {
      for (const route of controller.routes) {
        if (
          route.command === undefined
          && (route.auth === "authenticated" || route.auth === "permission" || route.permission !== undefined)
          && typeof options.authorizeRoute !== "function"
        ) {
          throw new BunNativeApplicationError(
            `Module "${compiled.name}" route "${route.method} ${controller.path}/${route.path}" requires authorization but authorizeRoute is unconfigured`,
            { code: "ROUTE_AUTHORIZATION_UNCONFIGURED" },
          );
        }
      }
    }
    if ((compiled.jobs?.length ?? 0) > 0 && typeof options.jobExecutor !== "function") {
      throw new BunNativeApplicationError(
        `Module "${compiled.name}" declares background jobs without a durable jobExecutor`,
        { code: "JOB_EXECUTOR_UNCONFIGURED" },
      );
    }
  }
}

export function createBunNativeApplication<RequestContext = unknown>(
  options: BunNativeApplicationOptions<RequestContext> = {},
): BunNativeApplication {
  const resolvedCommandGovernance = resolveEffectiveCommandGovernance(options);
  if (options.authorizeRoute !== undefined && typeof options.authorizeRoute !== "function") {
    throw new BunNativeApplicationError("Application authorizeRoute must be a callable function", {
      code: "ROUTE_AUTHORIZATION_UNCONFIGURED",
    });
  }
  if (options.jobExecutor !== undefined && typeof options.jobExecutor !== "function") {
    throw new BunNativeApplicationError("Application jobExecutor must be a callable function", {
      code: "JOB_EXECUTOR_UNCONFIGURED",
    });
  }
  for (const compiled of options.modules ?? []) {
    assertNativeCommandGovernanceReady(compiled, resolvedCommandGovernance, options.commandExecutor);
  }
  const effectiveOptions: BunNativeApplicationOptions<RequestContext> =
    resolvedCommandGovernance !== undefined && options.commandGovernance === undefined
      ? { ...options, commandGovernance: resolvedCommandGovernance }
      : options;
  if (effectiveOptions.production === true) {
    assertNativeProductionReady(effectiveOptions);
    return createRawBunNativeApplication({
      ...effectiveOptions,
      requireStaticValidators: effectiveOptions.requireStaticValidators ?? true,
    });
  }
  return createRawBunNativeApplication(effectiveOptions);
}
