import type { DataCatalogDocument } from "./data-catalog";
import type { ApplicationGraph } from "./types";

export interface AsyncApiOptions {
  readonly title?: string;
  readonly version?: string;
  readonly serverUrl?: string;
  readonly catalog?: DataCatalogDocument;
}

export interface AsyncApiMessage {
  readonly name: string;
  readonly title?: string;
  readonly contentType: string;
  readonly payload: Record<string, unknown>;
}

export interface AsyncApiChannel {
  readonly address: string;
  readonly description?: string;
  readonly messages: Record<string, AsyncApiMessage>;
}

export interface AsyncApiOperation {
  readonly action: "send" | "receive";
  readonly channel: { readonly $ref: string };
  readonly summary?: string;
  readonly messages: Array<{ readonly $ref: string }>;
  readonly "x-supacloud"?: Record<string, unknown>;
}

export interface AsyncApiDocument {
  readonly asyncapi: "3.0.0";
  readonly info: {
    readonly title: string;
    readonly version: string;
  };
  readonly servers?: Record<string, { readonly host: string; readonly protocol: string; readonly description?: string }>;
  readonly channels: Record<string, AsyncApiChannel>;
  readonly operations: Record<string, AsyncApiOperation>;
}

export interface AsyncApiDiffChange {
  readonly kind: "breaking" | "non-breaking";
  readonly code: string;
  readonly path: string;
  readonly message: string;
}

export interface AsyncApiDiffResult {
  readonly ok: boolean;
  readonly breaking: AsyncApiDiffChange[];
  readonly changes: AsyncApiDiffChange[];
}

function sanitizeKey(value: string): string {
  return value.replace(/[^A-Za-z0-9_.-]+/g, "_");
}

function mapCatalogTypeToJsonSchema(typeName: string, array: boolean): Record<string, unknown> {
  let base: Record<string, unknown>;
  switch (typeName) {
    case "Int":
      base = { type: "integer" };
      break;
    case "Float":
    case "Decimal":
      base = { type: "number" };
      break;
    case "Boolean":
      base = { type: "boolean" };
      break;
    case "Json":
      base = { type: "object", additionalProperties: true };
      break;
    default:
      base = { type: "string" };
      break;
  }
  return array ? { type: "array", items: base } : base;
}

/**
 * Generates an AsyncAPI 3.0.0 specification from compiled `@Job` queues, `@Command`
 * completion events, and optional `DataCatalogDocument` Realtime CDC channels.
 */
export function renderAsyncApi(
  graph: ApplicationGraph,
  options: AsyncApiOptions = {},
): AsyncApiDocument {
  const channels: Record<string, AsyncApiChannel> = {};
  const operations: Record<string, AsyncApiOperation> = {};

  for (const mod of [...graph.modules].sort((a, b) => a.name.localeCompare(b.name))) {
    for (const job of [...(mod.jobs ?? [])].sort((a, b) => a.name.localeCompare(b.name))) {
      const channelId = sanitizeKey(`pgmq.${mod.name}.${job.name}`);
      const msgName = `${job.className}Payload`;
      channels[channelId] = {
        address: `pgmq/${mod.name}/${job.name}`,
        description: `PGMQ ${job.mode ?? "task"} channel for ${mod.name}.${job.className}`,
        messages: {
          [msgName]: {
            name: msgName,
            title: job.name,
            contentType: "application/json",
            payload: {
              type: "object",
              properties: {
                job: { type: "string", const: job.name },
                inputSchema: { type: "string", ...(job.input ? { const: job.input } : {}) },
                outputSchema: { type: "string", ...(job.output ? { const: job.output } : {}) },
                payload: { type: "object", additionalProperties: true },
              },
              required: ["job", "payload"],
            },
          },
        },
      };

      const opId = sanitizeKey(`consume_${mod.name}_${job.name}`);
      operations[opId] = {
        action: "receive",
        channel: { $ref: `#/channels/${channelId}` },
        summary: `Consume ${job.mode ?? "task"} job ${job.name}`,
        messages: [{ $ref: `#/channels/${channelId}/messages/${msgName}` }],
        "x-supacloud": {
          module: mod.name,
          className: job.className,
          mode: job.mode ?? "task",
          idempotency: job.idempotency ?? "none",
          maxAttempts: job.maxAttempts ?? null,
          timeoutSec: job.timeoutSec ?? null,
        },
      };
    }

    for (const cmd of [...mod.commands].sort((a, b) => a.name.localeCompare(b.name))) {
      const channelId = sanitizeKey(`command.${mod.name}.${cmd.name}`);
      const msgName = `${cmd.className}CompletedEvent`;
      channels[channelId] = {
        address: `commands/${mod.name}/${cmd.name}`,
        description: `Durable Command outcome channel for ${cmd.name}`,
        messages: {
          [msgName]: {
            name: msgName,
            contentType: "application/json",
            payload: {
              type: "object",
              properties: {
                command: { type: "string", const: cmd.name },
                operationKey: { type: "string" },
                status: { type: "string", enum: ["confirmed", "rejected"] },
                transaction: { type: "string", const: cmd.transaction },
                idempotency: { type: "string", const: cmd.idempotency },
              },
              required: ["command", "operationKey", "status"],
            },
          },
        },
      };

      const opId = sanitizeKey(`emit_${mod.name}_${cmd.name}`);
      operations[opId] = {
        action: "send",
        channel: { $ref: `#/channels/${channelId}` },
        summary: `Emit receipt outcome for command ${cmd.name}`,
        messages: [{ $ref: `#/channels/${channelId}/messages/${msgName}` }],
        "x-supacloud": {
          module: mod.name,
          command: cmd.name,
          permission: cmd.permission ?? null,
        },
      };
    }
  }

  if (options.catalog) {
    for (const model of [...options.catalog.models].sort((a, b) => a.table.localeCompare(b.table))) {
      if (model.ignored) continue;
      const channelId = sanitizeKey(`realtime.${model.schema}.${model.table}`);
      const msgName = `${model.name}ChangeEvent`;
      const recordProps: Record<string, unknown> = {};
      const requiredCols: string[] = [];
      for (const field of model.fields) {
        if (field.ignored || field.kind === "relation") continue;
        recordProps[field.column] = mapCatalogTypeToJsonSchema(field.typeName, field.array);
        if (!field.optional) requiredCols.push(field.column);
      }
      channels[channelId] = {
        address: `realtime:postgres_changes:${model.schema}:${model.table}`,
        description: `Supabase Realtime CDC channel for ${model.schema}.${model.table}`,
        messages: {
          [msgName]: {
            name: msgName,
            contentType: "application/json",
            payload: {
              type: "object",
              properties: {
                eventType: { type: "string", enum: ["INSERT", "UPDATE", "DELETE"] },
                schema: { type: "string", const: model.schema },
                table: { type: "string", const: model.table },
                new: { type: "object", properties: recordProps, required: requiredCols },
                old: { type: "object", properties: recordProps },
              },
              required: ["eventType", "schema", "table"],
            },
          },
        },
      };

      const opId = sanitizeKey(`subscribe_${model.schema}_${model.table}`);
      operations[opId] = {
        action: "receive",
        channel: { $ref: `#/channels/${channelId}` },
        summary: `Subscribe to CDC events for ${model.schema}.${model.table}`,
        messages: [{ $ref: `#/channels/${channelId}/messages/${msgName}` }],
      };
    }
  }

  return {
    asyncapi: "3.0.0",
    info: {
      title: options.title ?? "SupaCloud Application AsyncAPI",
      version: options.version ?? "1.0.0",
    },
    ...(options.serverUrl
      ? {
          servers: {
            primary: {
              host: options.serverUrl.replace(/^[a-z]+:\/\//i, ""),
              protocol: options.serverUrl.startsWith("ws") ? "wss" : "postgres",
            },
          },
        }
      : {}),
    channels,
    operations,
  };
}

export function diffAsyncApiDocuments(
  previous: AsyncApiDocument,
  current: AsyncApiDocument,
): AsyncApiDiffResult {
  const changes: AsyncApiDiffChange[] = [];

  for (const [channelId, prevChannel] of Object.entries(previous.channels)) {
    const currChannel = current.channels[channelId];
    if (!currChannel) {
      changes.push({
        kind: "breaking",
        code: "asyncapi-channel-removed",
        path: `channels.${channelId}`,
        message: `Channel "${channelId}" (${prevChannel.address}) was removed.`,
      });
      continue;
    }
    if (prevChannel.address !== currChannel.address) {
      changes.push({
        kind: "breaking",
        code: "asyncapi-channel-address-changed",
        path: `channels.${channelId}.address`,
        message: `Channel "${channelId}" address changed from "${prevChannel.address}" to "${currChannel.address}".`,
      });
    }
    for (const [msgName, prevMsg] of Object.entries(prevChannel.messages)) {
      const currMsg = currChannel.messages[msgName];
      if (!currMsg) {
        changes.push({
          kind: "breaking",
          code: "asyncapi-message-removed",
          path: `channels.${channelId}.messages.${msgName}`,
          message: `Message "${msgName}" was removed from channel "${channelId}".`,
        });
        continue;
      }
      const prevProps = (prevMsg.payload["properties"] as Record<string, unknown> | undefined) ?? {};
      const currProps = (currMsg.payload["properties"] as Record<string, unknown> | undefined) ?? {};
      for (const propName of Object.keys(prevProps)) {
        if (!(propName in currProps)) {
          changes.push({
            kind: "breaking",
            code: "asyncapi-payload-property-removed",
            path: `channels.${channelId}.messages.${msgName}.payload.properties.${propName}`,
            message: `Payload property "${propName}" was removed from "${msgName}".`,
          });
        }
      }
    }
    for (const msgName of Object.keys(currChannel.messages)) {
      if (!(msgName in prevChannel.messages)) {
        changes.push({
          kind: "non-breaking",
          code: "asyncapi-message-added",
          path: `channels.${channelId}.messages.${msgName}`,
          message: `Message "${msgName}" was added to channel "${channelId}".`,
        });
      }
    }
  }

  for (const channelId of Object.keys(current.channels)) {
    if (!(channelId in previous.channels)) {
      changes.push({
        kind: "non-breaking",
        code: "asyncapi-channel-added",
        path: `channels.${channelId}`,
        message: `Channel "${channelId}" was added.`,
      });
    }
  }

  for (const [opId, prevOp] of Object.entries(previous.operations)) {
    const currOp = current.operations[opId];
    if (!currOp) {
      changes.push({
        kind: "breaking",
        code: "asyncapi-operation-removed",
        path: `operations.${opId}`,
        message: `Operation "${opId}" was removed.`,
      });
      continue;
    }
    if (prevOp.action !== currOp.action) {
      changes.push({
        kind: "breaking",
        code: "asyncapi-operation-action-changed",
        path: `operations.${opId}.action`,
        message: `Operation "${opId}" action changed from "${prevOp.action}" to "${currOp.action}".`,
      });
    }
  }

  for (const opId of Object.keys(current.operations)) {
    if (!(opId in previous.operations)) {
      changes.push({
        kind: "non-breaking",
        code: "asyncapi-operation-added",
        path: `operations.${opId}`,
        message: `Operation "${opId}" was added.`,
      });
    }
  }

  const breaking = changes.filter((entry) => entry.kind === "breaking");
  return { ok: breaking.length === 0, breaking, changes };
}

export function formatAsyncApiDiff(diff: AsyncApiDiffResult): string {
  if (diff.changes.length === 0) return "No AsyncAPI contract changes detected.";
  return diff.changes
    .map((entry) => `[${entry.kind.toUpperCase()}] ${entry.code} (${entry.path}): ${entry.message}`)
    .join("\n");
}
