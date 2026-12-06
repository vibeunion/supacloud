import { expect, test } from "bun:test";
import type { AsyncApiDocument } from "./asyncapi";
import { diffProjectContracts, formatContractDiffReport } from "./contract-diff";

const baseOpenApi = {
  openapi: "3.1.0",
  info: { title: "Shop API", version: "1.0.0" },
  paths: {
    "/orders": {
      post: {
        operationId: "createOrder",
        responses: { "200": { description: "OK" } },
      },
    },
  },
};

const baseAsyncApi: AsyncApiDocument = {
  asyncapi: "3.0.0",
  info: { title: "Shop Events", version: "1.0.0" },
  channels: {
    ordersCreated: {
      address: "commands/orders/create",
      messages: {
        OrderCreated: {
          name: "OrderCreated",
          contentType: "application/json",
          payload: {
            type: "object",
            properties: {
              orderId: { type: "string" },
              totalCents: { type: "integer" },
            },
          },
        },
      },
    },
  },
  operations: {
    onOrderCreated: {
      action: "send",
      channel: { $ref: "#/channels/ordersCreated" },
      messages: [{ $ref: "#/channels/ordersCreated/messages/OrderCreated" }],
    },
  },
};

test("diffProjectContracts allows additive non-breaking changes across OpenAPI and AsyncAPI", () => {
  const nextOpenApi = {
    ...baseOpenApi,
    paths: {
      ...baseOpenApi.paths,
      "/health": {
        get: {
          operationId: "health",
          responses: { "200": { description: "OK" } },
        },
      },
    },
  };
  const nextAsyncApi: AsyncApiDocument = {
    ...baseAsyncApi,
    channels: {
      ...baseAsyncApi.channels,
      ordersPaid: {
        address: "commands/orders/pay",
        messages: {
          OrderPaid: {
            name: "OrderPaid",
            contentType: "application/json",
            payload: { type: "object", properties: { orderId: { type: "string" } } },
          },
        },
      },
    },
  };

  const report = diffProjectContracts({
    baselineOpenApi: baseOpenApi,
    currentOpenApi: nextOpenApi,
    baselineAsyncApi: baseAsyncApi,
    currentAsyncApi: nextAsyncApi,
  });
  expect(report.ok).toBe(true);
  expect(report.breakingCount).toBe(0);
  expect(report.nonBreakingCount).toBeGreaterThanOrEqual(2);
  expect(formatContractDiffReport(report)).toContain("passed");
});

test("diffProjectContracts flags breaking removals in OpenAPI and AsyncAPI payloads", () => {
  const brokenOpenApi = {
    ...baseOpenApi,
    paths: {},
  };
  const brokenAsyncApi: AsyncApiDocument = {
    ...baseAsyncApi,
    channels: {
      ordersCreated: {
        address: "commands/orders/create",
        messages: {
          OrderCreated: {
            name: "OrderCreated",
            contentType: "application/json",
            payload: {
              type: "object",
              properties: { orderId: { type: "string" } },
            },
          },
        },
      },
    },
  };

  const report = diffProjectContracts({
    baselineOpenApi: baseOpenApi,
    currentOpenApi: brokenOpenApi,
    baselineAsyncApi: baseAsyncApi,
    currentAsyncApi: brokenAsyncApi,
  });
  expect(report.ok).toBe(false);
  expect(report.breakingCount).toBe(2);
  expect(report.breaking.map((b) => b.surface).sort()).toEqual(["asyncapi", "openapi"]);
  expect(formatContractDiffReport(report)).toContain("BLOCKED");
});
