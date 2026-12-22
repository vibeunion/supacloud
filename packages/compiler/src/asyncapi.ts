import type { TSchema } from "typebox";
import type { DataCatalogDocument } from "./data-catalog";
import { featureTransitionForRoute } from "./feature";
import {
  expandNonRecursiveJsonRefs,
  extractCatalogRouteSchemas,
  inspectAotCoverage,
  routeSchemaGraphKey,
  type AotRouteCoverageEntry,
  type ResponseSerializerTrustMode,
} from "./route-schema-aot";
import { buildTrustAxiomsManifest, type AutoPromotedRouteProof } from "./trust-axioms";
import type { ApplicationGraph } from "./types";
import { joinRoutePaths } from "./util";

export interface AsyncApiOptions {
  readonly title?: string;
  readonly version?: string;
  readonly serverUrl?: string;
  readonly catalog?: DataCatalogDocument;
  /** Attach sanitized compile-time AOT & catalog auto-promotion metadata (`x-supacloud-aot`) on streaming messages. */
  readonly includeAotMetadata?: boolean;
}

export interface AsyncApiMessageAotMetadata {
  readonly trustMode: ResponseSerializerTrustMode;
  readonly proofSelector: string;
  readonly schemaSymbol: string;
  readonly staticValidator: boolean;
  readonly staticSerializer: boolean;
  readonly promotedFieldCount: number;
  readonly dateConvertedPaths: readonly string[];
  readonly retainedResidualCheckCount: number;
}

export interface AsyncApiMessage {
  readonly name: string;
  readonly title?: string;
  readonly contentType: string;
  readonly payload: Record<string, unknown>;
  readonly "x-supacloud-aot"?: AsyncApiMessageAotMetadata;
}

export interface AsyncApiChannel {
  readonly address: string;
  readonly description?: string;
  readonly messages: Record<string, AsyncApiMessage>;
  readonly "x-supacloud"?: Record<string, unknown>;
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

const STREAM_VALIDATION_ERROR_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    ok: { const: false },
    code: { type: "string" },
    message: { type: "string" },
    status: { type: "integer" },
  },
  required: ["ok", "code", "message"],
  additionalProperties: true,
};

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeJsonSchemaNode(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sanitizeJsonSchemaNode);
  }
  if (!isPlainRecord(value)) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    if (key.startsWith("~") || typeof item === "function" || typeof item === "symbol") continue;
    out[key] = sanitizeJsonSchemaNode(item);
  }
  return out;
}

/**
 * Generates an AsyncAPI 3.0.0 specification from compiled `@Job` queues, `@Command`
 * completion events, HTTP server-push `@Sse` / `@Ndjson` streaming routes, and
 * optional `DataCatalogDocument` Realtime CDC channels.
 */
export function renderAsyncApi(
  graph: ApplicationGraph,
  options: AsyncApiOptions = {},
): AsyncApiDocument {
  const channels: Record<string, AsyncApiChannel> = {};
  const operations: Record<string, AsyncApiOperation> = {};
  const catalogSchemas = options.catalog ? extractCatalogRouteSchemas(options.catalog) : undefined;
  const externalRefIndex = new Map<string, TSchema>();
  if (catalogSchemas) {
    for (const [sym, schema] of catalogSchemas.entries()) externalRefIndex.set(sym, schema);
  }
  for (const [graphKey, raw] of Object.entries(graph.routeSchemas ?? {})) {
    if (!isPlainRecord(raw)) continue;
    const colon = graphKey.lastIndexOf(":");
    const sym = colon >= 0 ? graphKey.slice(colon + 1) : graphKey;
    if (sym.length > 0 && !externalRefIndex.has(sym)) externalRefIndex.set(sym, raw as TSchema);
    const schemaId = raw["$id"];
    if (typeof schemaId === "string" && schemaId.length > 0) externalRefIndex.set(schemaId, raw as TSchema);
  }

  const resolveRouteJsonSchema = (importPath: string | undefined, symbol: string): Record<string, unknown> => {
    const exactKey = routeSchemaGraphKey(importPath, symbol);
    const raw = graph.routeSchemas?.[exactKey]
      ?? graph.routeSchemas?.[routeSchemaGraphKey(undefined, symbol)]
      ?? catalogSchemas?.get(symbol);
    const expanded = raw ? expandNonRecursiveJsonRefs(raw as TSchema, externalRefIndex) : undefined;
    const cleaned = expanded ? sanitizeJsonSchemaNode(expanded) : (raw ? sanitizeJsonSchemaNode(raw) : undefined);
    return isPlainRecord(cleaned) && Object.keys(cleaned).length > 0
      ? cleaned
      : { type: "object", additionalProperties: true };
  };

  const includeAot = options.includeAotMetadata === true;
  const coverageByRoute = new Map<string, AotRouteCoverageEntry>();
  const proofByRouteSelector = new Map<string, AutoPromotedRouteProof>();
  if (includeAot) {
    const coverage = inspectAotCoverage(graph, options.catalog ? { catalog: options.catalog } : {});
    for (const r of coverage.routes) coverageByRoute.set(`${r.method} ${r.path}`, r);
    const axioms = buildTrustAxiomsManifest(graph, options.catalog ? { catalog: options.catalog } : {});
    for (const p of axioms.autoPromotedRoutes) proofByRouteSelector.set(`${p.method} ${p.path}::${p.selector}`, p);
  }

  const buildMessageAot = (
    routeKey: string,
    selector: string,
    schemaSymbol: string,
    eventName?: string,
  ): AsyncApiMessageAotMetadata | undefined => {
    if (!includeAot) return undefined;
    const cov = coverageByRoute.get(routeKey);
    const proof = proofByRouteSelector.get(`${routeKey}::${selector}`);
    const validatorBoundary = eventName ? `sse.${eventName}` : selector;
    const trustMode: ResponseSerializerTrustMode = eventName
      ? (cov?.sseEventTrustModes?.[eventName]
          ?? (cov?.serializerTrustMode === "manual-trusted" ? "manual-trusted" : (proof ? "catalog-auto-trusted" : "strict")))
      : (cov?.serializerTrustMode === "manual-trusted"
          ? "manual-trusted"
          : (proof ? "catalog-auto-trusted" : "strict"));
    const dateConvertedPaths: string[] = [];
    const retained = new Set<string>();
    for (const fp of proof?.fieldProofs ?? []) {
      if (fp.dateEncoding) dateConvertedPaths.push(fp.jsonPath);
      for (const r of fp.retainedResidualChecks) retained.add(r);
    }
    return {
      trustMode,
      proofSelector: selector,
      schemaSymbol,
      staticValidator: cov?.staticValidators.includes(validatorBoundary) ?? false,
      staticSerializer: cov?.staticSerializers.includes(validatorBoundary) ?? false,
      promotedFieldCount: proof?.fieldProofs.length ?? 0,
      dateConvertedPaths,
      retainedResidualCheckCount: retained.size,
    };
  };

  const commandByRef = new Map(
    graph.modules.flatMap((m) => m.commands.flatMap((c) => [[c.className, c] as const, [c.name, c] as const])),
  );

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

    for (const ctrl of [...mod.controllers].sort((a, b) => a.className.localeCompare(b.className))) {
      for (const route of [...ctrl.routes].sort((a, b) => a.handler.localeCompare(b.handler))) {
        if (route.sse === undefined && route.ndjson === undefined) continue;
        const fullPath = joinRoutePaths(ctrl.path, route.path);
        const routeKey = `${route.method} ${fullPath}`;
        const boundCmd = route.command ? commandByRef.get(route.command) : undefined;
        const ft = featureTransitionForRoute(mod, ctrl, route);
        const ftCmd = ft?.command ? commandByRef.get(ft.command) : undefined;
        const effectivePermission = route.permission ?? boundCmd?.permission ?? ftCmd?.permission ?? ft?.permission ?? null;

        if (route.sse !== undefined) {
          const channelId = sanitizeKey(`sse.${mod.name}.${ctrl.className}.${route.handler}`);
          const messages: Record<string, AsyncApiMessage> = {};
          const isDiscriminated = typeof route.sse === "object";
          if (typeof route.sse === "string") {
            const aotMeta = buildMessageAot(routeKey, "sse", route.sse);
            messages[route.sse] = {
              name: route.sse,
              title: route.title ?? `SSE frame (${route.sse})`,
              contentType: "text/event-stream",
              payload: resolveRouteJsonSchema(ctrl.schemaImports?.[route.sse], route.sse),
              ...(aotMeta === undefined ? {} : { "x-supacloud-aot": aotMeta }),
            };
          } else {
            for (const [eventName, sym] of Object.entries(route.sse).sort(([a], [b]) => a.localeCompare(b))) {
              const aotMeta = buildMessageAot(routeKey, `sse.${eventName}`, sym, eventName);
              messages[eventName] = {
                name: eventName,
                title: `${eventName} (${sym})`,
                contentType: "text/event-stream",
                payload: resolveRouteJsonSchema(ctrl.schemaImports?.[sym], sym),
                ...(aotMeta === undefined ? {} : { "x-supacloud-aot": aotMeta }),
              };
            }
          }
          messages["__error"] = {
            name: "__error",
            title: "W3C SSE mid-stream validation error frame",
            contentType: "text/event-stream",
            payload: STREAM_VALIDATION_ERROR_SCHEMA,
          };
          const cov = includeAot ? coverageByRoute.get(routeKey) : undefined;
          channels[channelId] = {
            address: fullPath,
            description: `HTTP ${route.method} Server-Sent Events stream for ${ctrl.className}.${route.handler}`,
            messages,
            "x-supacloud": {
              module: mod.name,
              controller: ctrl.className,
              handler: route.handler,
              method: route.method,
              protocol: "w3c-sse",
              discriminated: isDiscriminated,
              midStreamErrorFraming: "sse-error-event",
              ...(cov?.executionMode ? { executionMode: cov.executionMode } : {}),
            },
          };
          const opId = sanitizeKey(`stream_sse_${mod.name}_${ctrl.className}_${route.handler}`);
          operations[opId] = {
            action: "send",
            channel: { $ref: `#/channels/${channelId}` },
            summary: route.title ?? `Stream SSE events from ${route.method} ${fullPath}`,
            messages: Object.keys(messages).map((m) => ({ $ref: `#/channels/${channelId}/messages/${m}` })),
            "x-supacloud": {
              module: mod.name,
              controller: ctrl.className,
              handler: route.handler,
              method: route.method,
              path: fullPath,
              protocol: "w3c-sse",
              discriminated: isDiscriminated,
              midStreamErrorFraming: "sse-error-event",
              permission: effectivePermission,
            },
          };
        }

        if (route.ndjson !== undefined) {
          const channelId = sanitizeKey(`ndjson.${mod.name}.${ctrl.className}.${route.handler}`);
          const aotMeta = buildMessageAot(routeKey, "ndjson", route.ndjson);
          const messages: Record<string, AsyncApiMessage> = {
            [route.ndjson]: {
              name: route.ndjson,
              title: route.title ?? `NDJSON chunk (${route.ndjson})`,
              contentType: "application/x-ndjson",
              payload: resolveRouteJsonSchema(ctrl.schemaImports?.[route.ndjson], route.ndjson),
              ...(aotMeta === undefined ? {} : { "x-supacloud-aot": aotMeta }),
            },
          };
          const cov = includeAot ? coverageByRoute.get(routeKey) : undefined;
          channels[channelId] = {
            address: fullPath,
            description: `HTTP ${route.method} NDJSON stream for ${ctrl.className}.${route.handler}`,
            messages,
            "x-supacloud": {
              module: mod.name,
              controller: ctrl.className,
              handler: route.handler,
              method: route.method,
              protocol: "ndjson",
              discriminated: false,
              midStreamErrorFraming: "connection-abort",
              ...(cov?.executionMode ? { executionMode: cov.executionMode } : {}),
            },
          };
          const opId = sanitizeKey(`stream_ndjson_${mod.name}_${ctrl.className}_${route.handler}`);
          operations[opId] = {
            action: "send",
            channel: { $ref: `#/channels/${channelId}` },
            summary: route.title ?? `Stream NDJSON chunks from ${route.method} ${fullPath}`,
            messages: [{ $ref: `#/channels/${channelId}/messages/${route.ndjson}` }],
            "x-supacloud": {
              module: mod.name,
              controller: ctrl.className,
              handler: route.handler,
              method: route.method,
              path: fullPath,
              protocol: "ndjson",
              discriminated: false,
              midStreamErrorFraming: "connection-abort",
              permission: effectivePermission,
            },
          };
        }
      }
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
