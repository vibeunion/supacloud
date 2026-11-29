import { describe, expect, it } from "bun:test";
import type {
  CommandRuntimeCapabilities,
  CommandRuntimeGovernance,
  CommandRuntimeInvocation,
} from "./command_runtime";
import { defineCommandCapabilities } from "./command_runtime";

interface FixtureCommand {
  readonly name: string;
  readonly permission: string;
  readonly transaction: "required";
  readonly idempotency: "required";
  readonly audit: string;
}

type FixtureInvocation = CommandRuntimeInvocation<FixtureCommand>;

describe("command runtime contract", () => {
  it("keeps external effects from claiming database transactions", () => {
    expect(defineCommandCapabilities({
      boundary: "database",
      transaction: true,
    })).toEqual({ boundary: "database", transaction: true });
    expect(defineCommandCapabilities({
      boundary: "external",
      transaction: false,
    })).toEqual({ boundary: "external", transaction: false });
    const invalidCapabilities: CommandRuntimeCapabilities = {
      boundary: "external",
      transaction: true,
    };
    expect(() => defineCommandCapabilities(invalidCapabilities)).toThrow(
      "cannot claim database transactions",
    );
  });

  it("describes one adapter boundary for authorization, receipt, transaction and audit", async () => {
    const events: string[] = [];
    const governance: CommandRuntimeGovernance<FixtureInvocation> = {
      authorize: () => { events.push("authorize"); },
      idempotency: async (_invocation, next) => { events.push("idempotency"); return next(); },
      transaction: async (_invocation, next) => { events.push("transaction"); return next(); },
      audit: {
        succeeded: () => { events.push("audit"); },
        failed: () => { events.push("audit-failed"); },
      },
      rpc: {
        update: {
          capabilities: { boundary: "database", audit: true, idempotency: true, transaction: true },
          execute: async (_invocation, next) => next(),
        },
      },
    };

    await governance.authorize({
      command: { name: "case.update", permission: "case:update", transaction: "required", idempotency: "required", audit: "case.updated" },
      input: { body: {}, params: {}, query: {} },
      request: new Request("https://example.test"),
      requestContext: {},
      services: {},
    });
    expect(governance.rpc?.update.capabilities).toEqual({
      boundary: "database", audit: true, idempotency: true, transaction: true,
    });
    expect(events).toEqual(["authorize"]);
  });
});
