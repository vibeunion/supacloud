import type { StaticDecode, TSchema } from "typebox";

type StatusFamily = 1 | 2 | 3 | 4 | 5;

/** Response selectors shared by route decorators, Elysia and generated tooling. */
export type ResponseMapSelector =
  | number
  | `${number}`
  | "default"
  | `${StatusFamily}${"xx" | "XX"}`;

/** Discriminated Server-Sent Events schema map keyed by SSE `event:` name. */
export type SseSchemaMap = Readonly<Record<string, unknown>>;

/** Strongly typed Server-Sent Event frame yielded by a discriminated SSE route handler. */
export interface SseEventPacket<Event extends string = string, Data = unknown> {
  readonly event: Event;
  readonly data: Data;
  readonly id?: string;
  readonly retry?: number;
}

/** Construct a strongly typed discriminated SSE packet with optional `id` and `retry` fields. */
export function sseEvent<const Event extends string, Data>(
  event: Event,
  data: Data,
  options?: { readonly id?: string; readonly retry?: number },
): SseEventPacket<Event, Data> {
  const packet: SseEventPacket<Event, Data> = {
    event,
    data,
    ...(options?.id !== undefined ? { id: options.id } : {}),
    ...(options?.retry !== undefined ? { retry: options.retry } : {}),
  };
  Object.defineProperty(packet, "__supacloudSse", {
    value: true,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return packet;
}

/** The schema fields understood by every SupaCloud HTTP route. */
export interface RouteContractSchemas {
  body?: unknown | undefined;
  params?: unknown | undefined;
  query?: unknown | undefined;
  headers?: unknown | undefined;
  cookie?: unknown | undefined;
  /** @deprecated Use `responses` with an explicit HTTP status map. */
  response?: unknown | undefined;
  responses?: Readonly<Partial<Record<ResponseMapSelector, unknown>>> | undefined;
  /**
   * Static TypeBox schema (or `{ [eventName]: Schema }` discriminated map) for
   * Server-Sent Events (`text/event-stream; charset=utf-8`).
   */
  sse?: unknown | undefined;
  /**
   * Static TypeBox schema for each newline-delimited JSON (`application/x-ndjson`)
   * streaming item.
   */
  ndjson?: unknown | undefined;
}

type DecodeSchema<Schema> = Schema extends TSchema ? StaticDecode<Schema> : unknown;

/** Union of discriminated `{ event, data, id?, retry? }` packets for an SSE event map. */
export type DiscriminatedSseOutput<Map extends SseSchemaMap> = {
  [Event in keyof Map & string]: SseEventPacket<Event, DecodeSchema<Map[Event]>>;
}[keyof Map & string];

/** A response map is keyed by the HTTP status code emitted by the handler. */
export type RouteResponseMap<Schemas extends RouteContractSchemas> =
  Schemas["responses"] extends Readonly<Record<string | number, unknown>>
    ? { [Code in keyof Schemas["responses"]]: DecodeSchema<Schemas["responses"][Code]> }
    : never;

type PreFlightEarlyReturn<Schemas extends RouteContractSchemas> =
  Schemas["responses"] extends Readonly<Record<string | number, unknown>>
    ? Response | RouteResponseMap<Schemas>[keyof RouteResponseMap<Schemas>]
    : Response;

/** The decoded request envelope supplied to a schema-aware route handler. */
export interface RouteHandlerInput<Schemas extends RouteContractSchemas = RouteContractSchemas> {
  body: DecodeSchema<Schemas["body"]>;
  params: DecodeSchema<Schemas["params"]>;
  query: DecodeSchema<Schemas["query"]>;
  headers: DecodeSchema<Schemas["headers"]>;
  cookie: DecodeSchema<Schemas["cookie"]>;
  request: Request;
  context: unknown;
}

/** The decoded result type for a single response schema, status-code map, SSE stream, or NDJSON stream. */
export type RouteHandlerOutput<Schemas extends RouteContractSchemas = RouteContractSchemas> =
  Schemas["sse"] extends TSchema
    ?
      | AsyncIterable<DecodeSchema<Schemas["sse"]> | SseEventPacket<string, DecodeSchema<Schemas["sse"]>>>
      | Iterable<DecodeSchema<Schemas["sse"]> | SseEventPacket<string, DecodeSchema<Schemas["sse"]>>>
      | PreFlightEarlyReturn<Schemas>
    : Schemas["sse"] extends SseSchemaMap
      ?
        | AsyncIterable<DiscriminatedSseOutput<Schemas["sse"]>>
        | Iterable<DiscriminatedSseOutput<Schemas["sse"]>>
        | PreFlightEarlyReturn<Schemas>
      : Schemas["ndjson"] extends TSchema
        ?
          | AsyncIterable<DecodeSchema<Schemas["ndjson"]>>
          | Iterable<DecodeSchema<Schemas["ndjson"]>>
          | PreFlightEarlyReturn<Schemas>
        : Schemas["responses"] extends Readonly<Record<string | number, unknown>>
          ? RouteResponseMap<Schemas>[keyof RouteResponseMap<Schemas>]
          : DecodeSchema<Schemas["response"]>;

/** Function shape for handlers that consume the complete decoded route envelope. */
export type RouteHandler<Schemas extends RouteContractSchemas = RouteContractSchemas> = (
  input: RouteHandlerInput<Schemas>,
) => RouteHandlerOutput<Schemas> | Promise<RouteHandlerOutput<Schemas>>;

/**
 * A handler together with the contract it was authored against. The binding
 * is useful for functional route registration and keeps the contract visible
 * to tooling without making callers repeat a generic type argument.
 */
export interface RouteHandlerBinding<Schemas extends RouteContractSchemas = RouteContractSchemas> {
  readonly contract: Readonly<Schemas>;
  readonly handler: RouteHandler<Schemas>;
}

/**
 * Keeps a route's schemas together so the same object can be reused by
 * decorators, generated clients and documentation tooling.
 */
export function defineRouteContract<const Schemas extends RouteContractSchemas>(
  schemas: Schemas,
): Readonly<Schemas> {
  return Object.freeze({ ...schemas });
}

/**
 * Contextually types a route handler from the contract passed as the first
 * argument. `NoInfer` deliberately makes the schema value the sole source of
 * the handler's input and output types.
 */
export function defineRouteHandler<const Schemas extends RouteContractSchemas>(
  contract: Schemas,
  handler: RouteHandler<NoInfer<Schemas>>,
): RouteHandler<Schemas> {
  return handler;
}

/**
 * Creates a portable contract/handler pair for functional adapters. This is
 * the object form of `defineRouteHandler`; both APIs share the same inferred
 * handler type and schema identity.
 */
export function defineTypedRoute<const Schemas extends RouteContractSchemas>(
  contract: Schemas,
  handler: RouteHandler<NoInfer<Schemas>>,
): RouteHandlerBinding<Schemas> {
  return Object.freeze({
    contract,
    handler,
  });
}
