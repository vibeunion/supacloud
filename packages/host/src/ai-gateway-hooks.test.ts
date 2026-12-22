import { describe, expect, test } from "bun:test";
import {
  createAiGatewayHookHandler,
  type AiShadowReportPayload,
  type AiUsageEventPayload,
} from "./ai-gateway-hooks.js";

describe("createAiGatewayHookHandler", () => {
  test("enforces internal token and routes pre-request, usage batch, and shadow reports", async () => {
    const receivedUsage: AiUsageEventPayload[] = [];
    const receivedShadow: AiShadowReportPayload[] = [];

    const handler = createAiGatewayHookHandler({
      internalToken: "secret-hook-token",
      onPreRequest: (input) => {
        if (input.model === "blocked-model") {
          return {
            action: "deny",
            status: 403,
            code: "MODEL_POLICY_BLOCKED",
            message: "Model is disabled by workspace policy",
          };
        }
        return {
          action: "mutate",
          overrideModel: "gpt-4o-mini",
        };
      },
      onUsageBatch: (events) => {
        receivedUsage.push(...events);
      },
      onShadowReport: (report) => {
        receivedShadow.push(report);
      },
    });

    // Missing token -> 401
    const unauth = await handler(
      new Request("http://localhost/internal/ai-hooks/pre-request", {
        method: "POST",
        body: JSON.stringify({ model: "gpt-4o" }),
      }),
    );
    expect(unauth.status).toBe(401);

    // Pre-request deny
    const denied = await handler(
      new Request("http://localhost/internal/ai-hooks/pre-request", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-supacloud-internal-auth": "secret-hook-token",
        },
        body: JSON.stringify({
          requestId: "req_1",
          projectRef: "proj_a",
          endpoint: "chat/completions",
          model: "blocked-model",
          stream: false,
          payload: {},
        }),
      }),
    );
    expect(denied.status).toBe(200);
    expect(await denied.json()).toEqual({
      action: "deny",
      status: 403,
      code: "MODEL_POLICY_BLOCKED",
      message: "Model is disabled by workspace policy",
    });

    // Usage batch ingestion
    const usageResp = await handler(
      new Request("http://localhost/internal/ai-hooks/usage", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret-hook-token",
        },
        body: JSON.stringify({
          events: [
            {
              requestId: "req_2",
              projectRef: "proj_a",
              virtualKeyId: "vk_1",
              providerId: "up_1",
              providerKind: "openai",
              endpoint: "chat/completions",
              model: "gpt-4o-mini",
              promptTokens: 10,
              completionTokens: 20,
              cachedTokens: 0,
              totalTokens: 30,
              ttftMs: 120,
              durationMs: 450,
              status: 200,
              stream: true,
              aborted: false,
              shadow: false,
              timestampMs: 1_700_000_000_000,
            },
          ],
        }),
      }),
    );
    expect(usageResp.status).toBe(200);
    expect(await usageResp.json()).toEqual({ ok: true, accepted: 1 });
    expect(receivedUsage).toHaveLength(1);
    expect(receivedUsage[0]?.totalTokens).toBe(30);

    // Shadow mirror report
    const shadowResp = await handler(
      new Request("http://localhost/internal/ai-hooks/shadow", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-supacloud-internal-auth": "secret-hook-token",
        },
        body: JSON.stringify({
          requestId: "req_2",
          projectRef: "proj_a",
          primaryUpstreamId: "up_1",
          shadowUpstreamId: "up_2",
          model: "gpt-4o-mini",
          primaryStatus: 200,
          shadowStatus: 200,
          primaryLatencyMs: 400,
          shadowLatencyMs: 510,
        }),
      }),
    );
    expect(shadowResp.status).toBe(200);
    expect(receivedShadow).toHaveLength(1);
    expect(receivedShadow[0]?.shadowUpstreamId).toBe("up_2");
  });
});

function matchesJsonType(value: unknown, ty: string): boolean {
  if (ty === "null") return value === null;
  if (ty === "array") return Array.isArray(value);
  if (ty === "object") return typeof value === "object" && value !== null && !Array.isArray(value);
  if (ty === "integer") return typeof value === "number" && Number.isInteger(value);
  if (ty === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === ty;
}

type JsonSchemaNode = {
  $ref?: string;
  oneOf?: JsonSchemaNode[];
  const?: unknown;
  type?: string | string[];
  required?: string[];
  additionalProperties?: boolean;
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
};

type JsonSchemaRoot = { $defs: Record<string, JsonSchemaNode> };

function validateSchema(value: unknown, schema: JsonSchemaNode, root: JsonSchemaRoot): string | null {
  if (typeof schema.$ref === "string") {
    const name = schema.$ref.replace("#/$defs/", "");
    return validateSchema(value, root.$defs[name]!, root);
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter(
      (variant) => validateSchema(value, variant, root) === null,
    ).length;
    return matches === 1 ? null : `oneOf matched ${matches} variants`;
  }
  if ("const" in schema && value !== schema.const) {
    return `expected const ${JSON.stringify(schema.const)}`;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((ty) => matchesJsonType(value, ty))) {
      return `type mismatch: expected ${JSON.stringify(schema.type)}`;
    }
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!(key in object)) return `missing required property ${key}`;
    }
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(object)) {
        if (!(key in (schema.properties ?? {}))) return `unexpected property ${key}`;
      }
    }
    for (const [key, propertySchema] of Object.entries(schema.properties ?? {})) {
      if (key in object) {
        const error = validateSchema(object[key], propertySchema, root);
        if (error) return `${key}: ${error}`;
      }
    }
  }
  if (Array.isArray(value) && schema.items) {
    for (const [index, item] of value.entries()) {
      const error = validateSchema(item, schema.items, root);
      if (error) return `[${index}]: ${error}`;
    }
  }
  return null;
}

function tsInterfaceShape(source: string, name: string) {
  const match = source.match(new RegExp(`export interface ${name} \\{([\\s\\S]*?)\\n\\}`));
  if (!match) throw new Error(`missing interface ${name}`);
  const required: string[] = [];
  const optional: string[] = [];
  for (const line of match[1].split("\n")) {
    const field = line.match(/^\s*(\w+)(\?)?:/);
    if (!field) continue;
    (field[2] ? optional : required).push(field[1]);
  }
  return { required: required.sort(), optional: optional.sort() };
}

function expectedDecisionFields(source: string): string[] {
  const match = source.match(/export type AiPreRequestDecision =([\s\S]*?);\n\nexport interface/);
  if (!match) throw new Error("missing AiPreRequestDecision type");
  const fields = new Set<string>();
  for (const field of match[1].matchAll(/\b(\w+)\??:/g)) {
    fields.add(field[1]);
  }
  return [...fields].sort();
}

test("canonical JSON schema matches TypeScript hook & usage contract fields and handler payloads", async () => {
  const schemaUrl = new URL(
    "../../../crates/ai-gateway/schema/ai-gateway-hooks.schema.json",
    import.meta.url,
  );
  const schema = (await Bun.file(schemaUrl).json()) as JsonSchemaRoot;
  const source = await Bun.file(new URL("./ai-gateway-hooks.ts", import.meta.url)).text();

  expect(Object.keys(schema.$defs).sort()).toEqual([
    "AiPostResponseHookInput",
    "AiPreRequestDecision",
    "AiPreRequestHookInput",
    "AiShadowReport",
    "AiUsageEvent",
  ]);

  const interfaceParity: Array<[string, string]> = [
    ["AiPreRequestHookInput", "AiPreRequestHookInput"],
    ["AiPostResponseHookInput", "AiPostResponseHookInput"],
    ["AiUsageEventPayload", "AiUsageEvent"],
    ["AiShadowReportPayload", "AiShadowReport"],
  ];
  for (const [tsName, schemaName] of interfaceParity) {
    const shape = tsInterfaceShape(source, tsName);
    const def = schema.$defs[schemaName]!;
    const schemaRequired = [...(def.required ?? [])].sort();
    const schemaOptional = Object.keys(def.properties ?? {})
      .filter((key) => !schemaRequired.includes(key))
      .sort();
    expect(shape.required, `${tsName} required`).toEqual(schemaRequired);
    expect(shape.optional, `${tsName} optional`).toEqual(schemaOptional);
  }

  const decisionFields = [...expectedDecisionFields(source)].sort();
  const schemaDecisionFields = [
    ...new Set(
      (schema.$defs.AiPreRequestDecision?.oneOf ?? []).flatMap((variant) =>
        Object.keys(variant.properties ?? {}),
      ),
    ),
  ].sort();
  expect(schemaDecisionFields).toEqual(decisionFields);

  const seen: Record<string, unknown> = {};
  const handler = createAiGatewayHookHandler({
    onPreRequest: (input) => {
      seen.preRequest = input;
      return { action: "mutate", overrideModel: "gpt-4o-mini", payload: { temperature: 0.2 } };
    },
    onPostResponse: (input) => {
      seen.postResponse = input;
    },
    onUsageBatch: (events) => {
      seen.usage = events;
    },
    onShadowReport: (report) => {
      seen.shadow = report;
    },
  });
  const post = (path: string, body: unknown) =>
    handler(
      new Request(`http://localhost/internal/ai-hooks/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );

  const preInput = {
    requestId: "req_pre",
    projectRef: "proj_a",
    virtualKeyId: "vk_1",
    endpoint: "chat/completions",
    model: "gpt-4o",
    stream: true,
    payload: { model: "gpt-4o" },
  };
  expect(validateSchema(preInput, schema.$defs.AiPreRequestHookInput, schema)).toBeNull();
  const preResp = await post("pre-request", preInput);
  const preDecision = await preResp.json();
  expect(validateSchema(preDecision, schema.$defs.AiPreRequestDecision, schema)).toBeNull();

  const postInput = {
    requestId: "req_post",
    projectRef: "proj_a",
    virtualKeyId: null,
    providerId: "up_1",
    model: "gpt-4o-mini",
    status: 200,
    durationMs: 120,
    promptTokens: 10,
    completionTokens: 20,
    responsePreview: "{\"ok\":true}",
  };
  expect(validateSchema(postInput, schema.$defs.AiPostResponseHookInput, schema)).toBeNull();
  expect((await post("post-response", postInput)).status).toBe(200);

  const usageEvent = {
    requestId: "req_usage",
    projectRef: "proj_a",
    virtualKeyId: "vk_1",
    providerId: "up_1",
    providerKind: "openai",
    endpoint: "chat/completions",
    model: "gpt-4o-mini",
    promptTokens: 10,
    completionTokens: 20,
    cachedTokens: 0,
    totalTokens: 30,
    ttftMs: 120,
    durationMs: 450,
    status: 200,
    stream: true,
    aborted: false,
    shadow: false,
    timestampMs: 1_700_000_000_000,
  };
  expect(validateSchema(usageEvent, schema.$defs.AiUsageEvent, schema)).toBeNull();
  expect((await post("usage", { events: [usageEvent] })).status).toBe(200);

  const shadowReport = {
    requestId: "req_shadow",
    projectRef: "proj_a",
    primaryUpstreamId: "up_1",
    shadowUpstreamId: "up_2",
    model: "gpt-4o-mini",
    primaryStatus: 200,
    shadowStatus: 200,
    primaryLatencyMs: 400,
    shadowLatencyMs: 510,
  };
  expect(validateSchema(shadowReport, schema.$defs.AiShadowReport, schema)).toBeNull();
  expect((await post("shadow", shadowReport)).status).toBe(200);

  expect(seen.preRequest).toBeDefined();
  expect(seen.postResponse).toBeDefined();
  expect(seen.usage).toHaveLength(1);
  expect(seen.shadow).toBeDefined();
});
