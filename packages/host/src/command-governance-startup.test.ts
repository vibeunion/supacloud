import { describe, expect, it } from "bun:test";
import {
  assertProductionApplicationReady,
  createApplication,
  Type,
  type ApplicationOptions,
  type BunNativeCommandExecutor,
  type BunNativeCommandGovernance,
  type BunNativeCompiledCommand,
  type BunNativeCompiledModule,
} from "./index";

const passthroughExecutor: BunNativeCommandExecutor = (_invocation, next) => next();

const command: BunNativeCompiledCommand = {
  className: "UpdateCase",
  name: "case.update",
  permission: "case:update",
  audit: "case.updated",
  transaction: "required",
  idempotency: "required",
};

const complete: BunNativeCommandGovernance = {
  authorize: () => {},
  audit: { succeeded: () => {}, failed: () => {} },
  idempotency: passthroughExecutor,
  transaction: passthroughExecutor,
};

const rpcAdapter = {
  capabilities: { boundary: "database" as const, audit: true, idempotency: true, transaction: true },
  execute: passthroughExecutor,
};

function moduleWith(descriptor: BunNativeCompiledCommand = command): BunNativeCompiledModule {
  return { name: "case", createServices: () => ({}), controllers: [], commands: [descriptor] };
}

function bootUntyped(governance: unknown, descriptor: BunNativeCompiledCommand = command) {
  const options: Record<string, unknown> = { modules: [moduleWith(descriptor)] };
  if (governance !== undefined) {
    options["commandGovernance"] = governance;
  }
  return Reflect.apply(createApplication, undefined, [options]);
}

function expectStartupFailure(run: () => unknown, code: string): void {
  let error: unknown = undefined;
  try {
    run();
  } catch (caught) {
    error = caught;
  }
  expect(error).toMatchObject({ status: 500, code });
}

describe("@supacloud/host command governance startup validation", () => {
  const invalid: Array<[string, unknown, string]> = [
    ["absent governance", undefined, "COMMAND_GOVERNANCE_UNCONFIGURED"],
    ["missing authorization", { ...complete, authorize: undefined }, "COMMAND_AUTHORIZATION_UNCONFIGURED"],
    ["non-callable authorization", { ...complete, authorize: true }, "COMMAND_AUTHORIZATION_UNCONFIGURED"],
    ["missing audit", { ...complete, audit: undefined }, "COMMAND_AUDIT_UNCONFIGURED"],
    ["incomplete audit", { ...complete, audit: { succeeded: () => {} } }, "COMMAND_AUDIT_UNCONFIGURED"],
    ["non-callable audit", { ...complete, audit: { succeeded: true, failed: () => {} } }, "COMMAND_AUDIT_UNCONFIGURED"],
    ["missing idempotency", { ...complete, idempotency: undefined }, "COMMAND_IDEMPOTENCY_UNCONFIGURED"],
    ["non-callable idempotency", { ...complete, idempotency: {} }, "COMMAND_IDEMPOTENCY_UNCONFIGURED"],
    ["missing transaction", { ...complete, transaction: undefined }, "COMMAND_TRANSACTION_UNCONFIGURED"],
    ["non-callable transaction", { ...complete, transaction: true }, "COMMAND_TRANSACTION_UNCONFIGURED"],
  ];
  for (const [name, governance, code] of invalid) {
    it(`rejects ${name} even without a command-bound HTTP route`, () => {
      expectStartupFailure(() => bootUntyped(governance), code);
    });
  }

  const invalidRpc: Array<[string, unknown, string]> = [
    ["missing adapter", undefined, "COMMAND_RPC_UNCONFIGURED"],
    ["non-callable executor", { ...rpcAdapter, execute: true }, "COMMAND_RPC_UNCONFIGURED"],
    ["missing capabilities", { execute: rpcAdapter.execute }, "COMMAND_RPC_UNCONFIGURED"],
    ["null capabilities", { ...rpcAdapter, capabilities: null }, "COMMAND_RPC_UNCONFIGURED"],
    ["missing audit capability", { ...rpcAdapter, capabilities: { ...rpcAdapter.capabilities, audit: false } }, "COMMAND_AUDIT_UNCONFIGURED"],
    ["missing idempotency capability", { ...rpcAdapter, capabilities: { ...rpcAdapter.capabilities, idempotency: false } }, "COMMAND_IDEMPOTENCY_UNCONFIGURED"],
    ["missing transaction capability", { ...rpcAdapter, capabilities: { ...rpcAdapter.capabilities, transaction: false } }, "COMMAND_TRANSACTION_UNCONFIGURED"],
  ];
  for (const [name, adapter, code] of invalidRpc) {
    it(`rejects an RPC with ${name}`, () => {
      expectStartupFailure(
        () => bootUntyped({ ...complete, rpc: { update_case: adapter } }, { ...command, rpc: "update_case" }),
        code,
      );
    });
  }

  it("does not accept inherited RPC adapters or treat an empty RPC name as a local command", () => {
    expectStartupFailure(
      () => bootUntyped({ ...complete, rpc: Object.create({ update_case: rpcAdapter }) }, { ...command, rpc: "update_case" }),
      "COMMAND_RPC_UNCONFIGURED",
    );
    expectStartupFailure(() => bootUntyped(complete, { ...command, rpc: "" }), "COMMAND_RPC_UNCONFIGURED");
  });

  it("validates authorization for RPC commands as well as local commands", () => {
    expectStartupFailure(
      () => bootUntyped({ rpc: { update_case: rpcAdapter } }, { ...command, rpc: "update_case" }),
      "COMMAND_AUTHORIZATION_UNCONFIGURED",
    );
  });

  it("checks callable ports without invoking any business adapter at startup", () => {
    const calls: string[] = [];
    const governance: BunNativeCommandGovernance = {
      authorize: () => {
        calls.push("authorize");
      },
      audit: {
        succeeded: () => {
          calls.push("audit-success");
        },
        failed: () => {
          calls.push("audit-failure");
        },
      },
      idempotency: (_invocation, next) => {
        calls.push("idempotency");
        return next();
      },
      transaction: (_invocation, next) => {
        calls.push("transaction");
        return next();
      },
      rpc: {
        update_case: {
          ...rpcAdapter,
          execute: (_invocation, next) => {
            calls.push("rpc");
            return next();
          },
        },
      },
    };
    expect(() => bootUntyped(governance)).not.toThrow();
    expect(() => bootUntyped(governance, { ...command, rpc: "update_case" })).not.toThrow();
    expect(calls).toEqual([]);
  });

  it("preserves the explicit custom-executor escape hatch but rejects non-callable executors", () => {
    const options: ApplicationOptions = {
      modules: [moduleWith()],
      commandExecutor: (_invocation, next) => next(),
    };
    expect(() => createApplication(options)).not.toThrow();
    expectStartupFailure(
      () => Reflect.apply(createApplication, undefined, [{ modules: [moduleWith()], commandExecutor: true }]),
      "COMMAND_EXECUTOR_UNCONFIGURED",
    );
  });

  it("does not require governance for modules without commands", () => {
    const emptyModule: BunNativeCompiledModule = { ...moduleWith(), commands: [] };
    expect(() => createApplication({ modules: [emptyModule] })).not.toThrow();
  });

  it("validates every branch adapter at startup", () => {
    expectStartupFailure(
      () =>
        bootUntyped(
          {
            ...complete,
            rpc: { update_case: rpcAdapter },
          },
          {
            ...command,
            rpc: "update_case",
            branches: [
              {
                when: 'resource === "a"',
                rpc: "update_case",
                transaction: "required",
                idempotency: "required",
                audit: "updated",
              },
              { when: 'resource === "b"', rpc: "missing", transaction: "none", idempotency: "none" },
            ],
          },
        ),
      "COMMAND_BRANCHES_CONFLICT",
    );

    const { rpc: _unusedRpc, audit: _unusedAudit, ...branchBase } = command;
    expectStartupFailure(
      () =>
        bootUntyped(
          {
            ...complete,
            rpc: { update_case: rpcAdapter },
          },
          {
            ...branchBase,
            branches: [
              {
                when: 'resource === "a"',
                rpc: "update_case",
                transaction: "required",
                idempotency: "required",
                audit: "updated",
              },
              { when: 'resource === "b"', rpc: "missing", transaction: "none", idempotency: "none" },
            ],
          },
        ),
      "COMMAND_RPC_UNCONFIGURED",
    );
  });

  it("enforces authorizeRoute for non-command authenticated/permission routes in production mode", () => {
    const authModule: BunNativeCompiledModule = {
      name: "orders",
      createServices: () => ({ ordersController: { list: () => ({ ok: true }) } }),
      registerRoutes: (register) => {
        const controller = authModule.controllers[0]!;
        register(controller, controller.routes[0]!, "/orders");
      },
      controllers: [{
        path: "/orders",
        serviceKey: "ordersController",
        scope: "application",
        routes: [{
          method: "GET",
          path: "/",
          handler: "list",
          auth: "authenticated",
          invoker: (ctrl) => ctrl["list"]!(),
        }],
      }],
    };
    expectStartupFailure(() => createApplication({ modules: [authModule], production: true }), "ROUTE_AUTHORIZATION_UNCONFIGURED");
    expectStartupFailure(() => assertProductionApplicationReady({ modules: [authModule] }), "ROUTE_AUTHORIZATION_UNCONFIGURED");
    expectStartupFailure(
      () =>
        createApplication({
          production: true,
          modules: [{
            ...authModule,
            controllers: [{
              ...authModule.controllers[0]!,
              routes: [{ ...authModule.controllers[0]!.routes[0]!, auth: "permission", permission: "orders:read" }],
            }],
          }],
        }),
      "ROUTE_AUTHORIZATION_UNCONFIGURED",
    );
    expectStartupFailure(
      () =>
        createApplication({
          production: true,
          modules: [{
            ...authModule,
            controllers: [{
              ...authModule.controllers[0]!,
              routes: [{ method: "GET", path: "/", handler: "list", permission: "orders:read", invoker: (ctrl) => ctrl["list"]!() }],
            }],
          }],
        }),
      "ROUTE_AUTHORIZATION_UNCONFIGURED",
    );
    expect(() =>
      createApplication({
        modules: [authModule],
        production: true,
        authorizeRoute: () => {},
      }),
    ).not.toThrow();

    const publicAndCommandModule: BunNativeCompiledModule = {
      name: "cases",
      createServices: () => ({ ctrl: { ping: () => ({ ok: true }), update: () => ({ ok: true }) } }),
      registerRoutes: (register) => {
        const controller = publicAndCommandModule.controllers[0]!;
        for (const route of controller.routes) register(controller, route, `/cases${route.path}`);
      },
      controllers: [{
        path: "/cases",
        serviceKey: "ctrl",
        scope: "application",
        routes: [
          { method: "GET", path: "/ping", handler: "ping", auth: "public", invoker: (ctrl) => ctrl["ping"]!() },
          {
            method: "POST",
            path: "/update",
            handler: "update",
            auth: "permission",
            permission: "case:update",
            command: "case.update",
            invoker: (ctrl) => ctrl["update"]!(),
          },
        ],
      }],
      commands: [command],
    };
    expect(() =>
      createApplication({
        modules: [publicAndCommandModule],
        production: true,
        commandGovernance: complete,
      }),
    ).not.toThrow();
  });

  it("rejects missing registerRoutes, missing jobExecutor, and non-callable host hooks in production mode", () => {
    const missingRegisterRoutes: BunNativeCompiledModule = {
      name: "legacy",
      createServices: () => ({ ctrl: { ping: () => "ok" } }),
      controllers: [{
        path: "/legacy",
        serviceKey: "ctrl",
        scope: "application",
        routes: [{ method: "GET", path: "/ping", handler: "ping" }],
      }],
    };
    expectStartupFailure(
      () => createApplication({ modules: [missingRegisterRoutes], production: true }),
      "COMPILED_ROUTE_REGISTRATION_REQUIRED",
    );

    const jobModule: BunNativeCompiledModule = {
      name: "billing",
      createServices: () => ({}),
      controllers: [],
      jobs: [{ className: "InvoiceJob", name: "billing.invoice", serviceKey: "invoiceJob", scope: "job" }],
    };
    expectStartupFailure(
      () => createApplication({ modules: [jobModule], production: true }),
      "JOB_EXECUTOR_UNCONFIGURED",
    );
    expect(() =>
      createApplication({
        modules: [jobModule],
        production: true,
        jobExecutor: (_invocation, next) => next(),
      }),
    ).not.toThrow();

    expectStartupFailure(
      () => Reflect.apply(createApplication, undefined, [{ modules: [], authorizeRoute: "nope" }]),
      "ROUTE_AUTHORIZATION_UNCONFIGURED",
    );
    expectStartupFailure(
      () => Reflect.apply(createApplication, undefined, [{ modules: [], jobExecutor: "nope" }]),
      "JOB_EXECUTOR_UNCONFIGURED",
    );
  });

  it("defaults requireStaticValidators to true when production: true", () => {
    const unvalidatedRouteModule: BunNativeCompiledModule = {
      name: "items",
      createServices: () => ({ ctrl: { create: () => ({ ok: true }) } }),
      registerRoutes: (register) => {
        const controller = unvalidatedRouteModule.controllers[0]!;
        register(controller, controller.routes[0]!, "/items");
      },
      controllers: [{
        path: "/items",
        serviceKey: "ctrl",
        scope: "application",
        routes: [{
          method: "POST",
          path: "/",
          handler: "create",
          body: Type.Object({ name: Type.String() }),
          invoker: (ctrl) => ctrl["create"]!(),
        }],
      }],
    };
    expectStartupFailure(
      () => createApplication({ modules: [unvalidatedRouteModule], production: true }),
      "ROUTE_STATIC_VALIDATOR_REQUIRED",
    );
    expect(() =>
      createApplication({
        modules: [unvalidatedRouteModule],
        production: true,
        requireStaticValidators: false,
      }),
    ).not.toThrow();
  });
});
