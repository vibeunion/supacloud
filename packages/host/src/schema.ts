/**
 * Zero-Elysia TypeBox contract schema builder (`t`), runtime schema decoder,
 * HTTP status response helpers, and JSON response validation for `@supacloud/host`.
 *
 * Backed strictly by standard `typebox` value checking and AOT metadata.
 * with strictly static execution.
 */
import {
  Type,
  type Static,
  type StaticDecode,
  type TArray,
  type TBoolean,
  type TEnum,
  type TInteger,
  type TNull,
  type TNumber,
  type TObject,
  type TOptional,
  type TProperties,
  type TSchema,
  type TSchemaOptions,
  type TString,
  type TUnion,
  type TUnsafe,
} from "typebox";
import { HasCodec, Value } from "typebox/value";
import type {
  ResponseMapSelector as AppResponseMapSelector,
  RouteContractSchemas as AppRouteContractSchemas,
} from "@supacloud/app";
import { ApplicationError } from "./runtime-core.js";

export { Type };
export type { Static, StaticDecode as UnwrapSchema, TProperties, TSchema, TSchemaOptions };

/** Metadata key recognized by `@supacloud/compiler` (`http-decoder-aot.ts` & `route-schema-aot.ts`). */
export const HTTP_COERCE_META_KEY = "x-supacloud-http-coerce" as const;

export type HttpCoerceKind = "numeric" | "integer" | "boolean" | "array" | "json-object";

export type ResponseMapSelector = AppResponseMapSelector;
export type RouteContractSchemas = AppRouteContractSchemas;

export interface HostNumberSchemaOptions extends TSchemaOptions {
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  readonly multipleOf?: number;
}

export interface HostArraySchemaOptions extends TSchemaOptions {
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
}

export interface HostObjectSchemaOptions extends TSchemaOptions {
  readonly additionalProperties?: boolean | TSchema;
  readonly minProperties?: number;
  readonly maxProperties?: number;
}

export interface HostStringSchemaOptions extends TSchemaOptions {
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly format?: string;
}

/**
 * Zero-Elysia contract schema builder compatible with both `Type.*` and Elysia-style
 * `t.*` HTTP coercion helpers (`t.Numeric`, `t.IntegerString`, `t.BooleanString`,
 * `t.ArrayString`, `t.ObjectString`, `t.NumericEnum`, `t.Nullable`, `t.MaybeEmpty`,
 * `t.UnionEnum`, `t.Composite`, `t.RegExp`, `t.Options`, `t.File`).
 */
function buildArrayString(options?: HostArraySchemaOptions): TArray<TString>;
function buildArrayString<Item extends TSchema>(item: Item, options?: HostArraySchemaOptions): TArray<Item>;
function buildArrayString(
  itemOrOptions?: TSchema | HostArraySchemaOptions,
  maybeOptions: HostArraySchemaOptions = {},
): TSchema {
  const isItemSchema = isPlainRecord(itemOrOptions) && (
    Symbol.for("TypeBox.Kind") in itemOrOptions
    || "type" in itemOrOptions
    || "anyOf" in itemOrOptions
  );
  if (isItemSchema) {
    const itemSchema: TSchema = itemOrOptions;
    return Type.Array(itemSchema, {
      ...maybeOptions,
      [HTTP_COERCE_META_KEY]: "array",
    });
  }
  const opts: HostArraySchemaOptions = isPlainRecord(itemOrOptions) ? itemOrOptions : {};
  return Type.Array(Type.String(), {
    ...opts,
    [HTTP_COERCE_META_KEY]: "array",
  });
}

export const t = /* @__PURE__ */ Object.freeze({
  ...Type,
  Numeric(options: HostNumberSchemaOptions = {}): TNumber {
    return Type.Number({
      ...options,
      [HTTP_COERCE_META_KEY]: "numeric",
    });
  },
  IntegerString(options: HostNumberSchemaOptions = {}): TInteger {
    return Type.Integer({
      ...options,
      [HTTP_COERCE_META_KEY]: "integer",
    });
  },
  BooleanString(options: TSchemaOptions = {}): TBoolean {
    return Type.Boolean({
      ...options,
      [HTTP_COERCE_META_KEY]: "boolean",
    });
  },
  ArrayString: buildArrayString,
  ObjectString<Properties extends TProperties>(
    properties: Properties,
    options: HostObjectSchemaOptions = {},
  ): TObject<Properties> {
    return Type.Object(properties, {
      ...options,
      [HTTP_COERCE_META_KEY]: "json-object",
    });
  },
  NumericEnum(
    values: Record<string, string | number>,
    options: TSchemaOptions = {},
  ): TEnum<(string | number)[]> {
    const distinct: Array<string | number> = [];
    for (const [key, val] of Object.entries(values)) {
      if (!/^(?:0|[1-9]\d*)$/u.test(key) && !distinct.includes(val)) {
        distinct.push(val);
      }
    }
    const base = Type.Enum(distinct);
    return Type.With(base, {
      ...options,
      [HTTP_COERCE_META_KEY]: "numeric",
    });
  },
  Nullable<Schema extends TSchema>(
    schema: Schema,
    options: TSchemaOptions = {},
  ): TUnion<[Schema, TNull]> {
    return Type.Union([schema, Type.Null()], options);
  },
  MaybeEmpty<Schema extends TSchema>(
    schema: Schema,
    options: TSchemaOptions = {},
  ): TOptional<TUnion<[Schema, TNull]>> {
    return Type.Optional(Type.Union([schema, Type.Null()], options));
  },
  UnionEnum<const Values extends readonly (string | number)[]>(
    values: [...Values],
    options: TSchemaOptions = {},
  ) {
    return Type.Enum(values, options);
  },
  Composite<const Schemas extends readonly TSchema[]>(
    schemas: Schemas,
    options: HostObjectSchemaOptions = {},
  ): TSchema {
    return Type.With(Type.Evaluate(Type.Intersect([...schemas])), options);
  },
  RegExp(
    pattern: RegExp | string,
    options: Omit<HostStringSchemaOptions, "pattern"> = {},
  ): TString {
    return Type.String({
      ...options,
      pattern: typeof pattern === "string" ? pattern : pattern.source,
    });
  },
  Options<Schema extends TSchema>(
    schema: Schema,
    options: TSchemaOptions,
  ) {
    return Type.With(schema, options);
  },
  File(options: TSchemaOptions = {}): TUnsafe<File> {
    return Type.Unsafe({
      ...options,
      type: "object",
      format: "binary",
    }) as TUnsafe<File>;
  },
});

export class SchemaContractError extends Error {
  readonly code = "SCHEMA_CONTRACT_INVALID" as const;

  constructor() {
    super("Schema contract validation failed");
    this.name = "SchemaContractError";
  }
}

export type SchemaNormalizeMode = boolean | "exactMirror" | "typebox";

export interface SchemaDecoderOptions {
  /** Strip undeclared object properties unless explicitly disabled (`false`). */
  readonly normalize?: SchemaNormalizeMode;
  /** Opt-in HTTP string coercion for query/path payloads. */
  readonly coerce?: boolean;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function applyHttpCoerceHints(schema: TSchema, value: unknown): unknown {
  if (!isPlainRecord(schema)) return value;
  const coerceHint = schema[HTTP_COERCE_META_KEY];
  if (typeof value === "string") {
    if (coerceHint === "numeric") {
      const trimmed = value.trim();
      if (trimmed.length === 0) return value;
      const parsed = Number(trimmed);
      return Number.isFinite(parsed) ? parsed : value;
    }
    if (coerceHint === "integer") {
      const trimmed = value.trim();
      if (!/^[+-]?\d+$/u.test(trimmed)) return value;
      const parsed = Number.parseInt(trimmed, 10);
      return Number.isSafeInteger(parsed) ? parsed : value;
    }
    if (coerceHint === "boolean") {
      if (value === "true" || value === "1") return true;
      if (value === "false" || value === "0") return false;
      return value;
    }
    if (coerceHint === "array" || coerceHint === "json-object") {
      const trimmed = value.trim();
      if (
        (coerceHint === "array" && trimmed.startsWith("["))
        || (coerceHint === "json-object" && trimmed.startsWith("{"))
      ) {
        try {
          return JSON.parse(trimmed);
        } catch {
          return value;
        }
      }
      if (coerceHint === "array") {
        return trimmed.length === 0 ? [] : value.split(",");
      }
    }
  }
  const props = schema["properties"];
  if (isPlainRecord(props) && isPlainRecord(value)) {
    const out: Record<string, unknown> = { ...value };
    for (const [key, propSchema] of Object.entries(props)) {
      if (Object.hasOwn(out, key) && isPlainRecord(propSchema)) {
        out[key] = applyHttpCoerceHints(propSchema, out[key]);
      }
    }
    return out;
  }
  return value;
}

function hasUndeclaredObjectProperty(schema: TSchema, value: unknown): boolean {
  if (!isPlainRecord(schema) || !isPlainRecord(value)) return false;
  const props = schema["properties"];
  const additional = schema["additionalProperties"];
  if (isPlainRecord(props) && additional !== true && !isPlainRecord(additional)) {
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(props, key)) return true;
    }
  }
  if (isPlainRecord(props)) {
    for (const [key, propSchema] of Object.entries(props)) {
      if (Object.hasOwn(value, key) && isPlainRecord(propSchema)) {
        if (hasUndeclaredObjectProperty(propSchema, value[key])) return true;
      }
    }
  }
  return false;
}

/**
 * Zero-eval synchronous schema decoder backed by `typebox/value`.
 */
export function createSchemaDecoder<const Schema extends TSchema>(
  schema: Schema,
  options: SchemaDecoderOptions = {},
): (value: unknown) => StaticDecode<Schema> {
  const shouldNormalize = (options.normalize ?? true) !== false;
  const shouldCoerce = options.coerce === true;
  const usesCodec = HasCodec(schema);

  return (rawValue: unknown): StaticDecode<Schema> => {
    try {
      let candidate: unknown = isPlainRecord(rawValue) || Array.isArray(rawValue)
        ? structuredClone(rawValue)
        : rawValue;
      if (shouldCoerce) {
        candidate = applyHttpCoerceHints(schema, candidate);
        candidate = Value.Convert(schema, candidate);
      }
      candidate = Value.Default(schema, candidate);
      if (shouldNormalize) {
        candidate = Value.Clean(schema, candidate);
      } else if (hasUndeclaredObjectProperty(schema, candidate)) {
        throw new SchemaContractError();
      }
      if (usesCodec) {
        return Value.Decode(schema, candidate);
      }
      if (!Value.Check(schema, candidate)) {
        throw new SchemaContractError();
      }
      return Value.Parse(schema, candidate);
    } catch (err) {
      if (err instanceof SchemaContractError) throw err;
      throw new SchemaContractError();
    }
  };
}

export function defineRouteContract<const Schemas extends RouteContractSchemas>(
  schemas: Schemas,
): Readonly<Schemas> {
  return Object.freeze({ ...schemas });
}

export function defineJsonContract<const Input extends TSchema, const Result extends TSchema>(
  schemas: { readonly body: Input; readonly response: Result },
  request: (input: NoInfer<StaticDecode<Input>>) => {
    readonly method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    readonly url: string;
    readonly body?: unknown;
  },
  options: SchemaDecoderOptions = {},
): Readonly<{
  readonly body: Input;
  readonly response: Result;
  readonly input: (value: unknown) => StaticDecode<Input>;
  readonly result: (value: unknown) => StaticDecode<Result>;
  readonly request: typeof request;
}> {
  return Object.freeze({
    ...schemas,
    input: createSchemaDecoder(schemas.body, options),
    result: createSchemaDecoder(schemas.response, options),
    request,
  });
}

export const HOST_STATUS_BRAND = Symbol.for("supacloud.host.status");

export class HostStatus<const Code extends number = number, const Value = unknown> {
  readonly [HOST_STATUS_BRAND] = true as const;
  readonly status: Code;
  readonly code: Code;
  readonly response: Value;

  constructor(code: Code, response: Value) {
    this.status = code;
    this.code = code;
    this.response = response;
  }
}

export function status<const Code extends number, const Value>(
  code: Code,
  response: Value,
): HostStatus<Code, Value> {
  return new HostStatus(code, response);
}

const RESPONSE_STATUS_MIN = 100;
const RESPONSE_STATUS_MAX = 599;

const HTTP_STATUS_NAME_MAP: Readonly<Record<string, number>> = /* @__PURE__ */ Object.freeze({
  OK: 200,
  Created: 201,
  Accepted: 202,
  "No Content": 204,
  "Reset Content": 205,
  "Not Modified": 304,
  "Bad Request": 400,
  Unauthorized: 401,
  Forbidden: 403,
  "Not Found": 404,
  Conflict: 409,
  "Payload Too Large": 413,
  "Unsupported Media Type": 415,
  "Unprocessable Content": 422,
  "Too Many Requests": 429,
  "Internal Server Error": 500,
  "Not Implemented": 501,
  "Bad Gateway": 502,
  "Service Unavailable": 503,
});

export function responseSchemaForStatus(
  responses: Readonly<Record<string | number, unknown>>,
  statusCode: number,
): unknown | undefined {
  const exact = Object.hasOwn(responses, statusCode)
    ? responses[statusCode]
    : Object.hasOwn(responses, String(statusCode))
      ? responses[String(statusCode)]
      : undefined;
  if (exact !== undefined || Object.hasOwn(responses, statusCode) || Object.hasOwn(responses, String(statusCode))) {
    return exact;
  }
  const family = `${Math.floor(statusCode / 100)}XX`;
  if (Object.hasOwn(responses, family)) return responses[family];
  const lowerFamily = family.toLowerCase();
  if (Object.hasOwn(responses, lowerFamily)) return responses[lowerFamily];
  return Object.hasOwn(responses, "default") ? responses["default"] : undefined;
}

export function responseStatusDeclared(
  responses: Readonly<Record<string | number, unknown>>,
  statusCode: number,
): boolean {
  return responseSchemaForStatus(responses, statusCode) !== undefined
    || Object.hasOwn(responses, statusCode)
    || Object.hasOwn(responses, String(statusCode));
}

export function responseStatusOf(
  value: unknown,
  configuredStatus: number | string | undefined,
): number {
  if (value instanceof Response) return value.status;
  if (value instanceof HostStatus) {
    if (Number.isInteger(value.status) && value.status >= RESPONSE_STATUS_MIN && value.status <= RESPONSE_STATUS_MAX) {
      return value.status;
    }
  }
  if (isPlainRecord(value) && "response" in value) {
    const rawCode = typeof value["status"] === "number"
      ? value["status"]
      : typeof value["code"] === "number"
        ? value["code"]
        : undefined;
    if (rawCode !== undefined && Number.isInteger(rawCode) && rawCode >= RESPONSE_STATUS_MIN && rawCode <= RESPONSE_STATUS_MAX) {
      return rawCode;
    }
  }
  if (typeof configuredStatus === "number") return configuredStatus;
  if (typeof configuredStatus === "string" && Object.hasOwn(HTTP_STATUS_NAME_MAP, configuredStatus)) {
    const mapped = HTTP_STATUS_NAME_MAP[configuredStatus];
    if (typeof mapped === "number") return mapped;
  }
  return 200;
}

export function assertResponseStatusDeclared(
  responses: Readonly<Record<string | number, unknown>>,
  statusCode: number,
): void {
  if (responseStatusDeclared(responses, statusCode)) return;
  throw new TypeError("Response validation failed");
}

export type JsonResponseValidator<T> = (value: unknown) => value is T;

export function validatedJsonResponse<T>(
  validate: JsonResponseValidator<T>,
  value: NoInfer<T>,
  init?: ResponseInit,
): Response {
  if (init?.status === 204 || init?.status === 205 || init?.status === 304) {
    throw new TypeError("JSON responses cannot use a null-body status");
  }
  let body = "";
  try {
    const serialized = JSON.stringify(value);
    if (serialized === undefined || validate(JSON.parse(serialized)) !== true) {
      throw new Error("Invalid JSON response");
    }
    body = serialized;
  } catch {
    throw new ApplicationError("Response validation failed", {
      status: 500,
      code: "RESPONSE_VALIDATION_ERROR",
    });
  }

  const headers = new Headers(init?.headers);
  if (!headers.has("content-type")) headers.set("content-type", "application/json");
  return new Response(body, { ...init, headers });
}

export const applicationErrorDictionary = {
  ApplicationError,
  SchemaContractError,
} as const;

export type ApplicationErrorDictionary = typeof applicationErrorDictionary;
export type ApplicationErrorClass = ApplicationErrorDictionary[keyof ApplicationErrorDictionary];
