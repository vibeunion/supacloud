import type { FetchTransport } from "./bounded-rpc-fetch.js";
import { createCausalLsnTracker, MiniProgramHeaders, type CausalLsnTracker } from "./miniprogram/fetch.js";
import { resolveFetchTransport, throwIfAborted } from "./runtime-compat.js";

export type GenericTable = {
  Row: Record<string, unknown>;
  Insert: Record<string, unknown>;
  Update: Record<string, unknown>;
  Relationships?: unknown;
};

export type GenericView = {
  Row: Record<string, unknown>;
  Insert?: Record<string, unknown>;
  Update?: Record<string, unknown>;
  Relationships?: unknown;
};

export type GenericFunction = {
  Args: Record<string, unknown> | never;
  Returns: unknown;
};

export type GenericSchema = {
  Tables: Record<string, GenericTable>;
  Views?: Record<string, GenericView>;
  Functions?: Record<string, GenericFunction>;
  Enums?: Record<string, unknown>;
  CompositeTypes?: Record<string, unknown>;
};

export type GenericDatabase = {
  public: GenericSchema;
};

type TrimWhitespace<S extends string> = S extends ` ${infer R}`
  ? TrimWhitespace<R>
  : S extends `${infer L} `
    ? TrimWhitespace<L>
    : S extends `\n${infer R2}`
      ? TrimWhitespace<R2>
      : S extends `\t${infer R3}`
        ? TrimWhitespace<R3>
        : S;

type ParseSingleColumnToken<Token extends string> =
  TrimWhitespace<Token> extends `${infer Alias}:${infer Col}`
    ? Col extends `${infer Base}(${string}`
      ? TrimWhitespace<Base>
      : TrimWhitespace<Alias>
    : TrimWhitespace<Token> extends `${infer Col}::${string}`
      ? TrimWhitespace<Col>
      : TrimWhitespace<Token>;

type SplitColumnTokens<S extends string> = S extends `${infer Head},${infer Tail}`
  ? ParseSingleColumnToken<Head> | SplitColumnTokens<Tail>
  : ParseSingleColumnToken<S>;

export type SelectColumns<TRow, TQuery extends string = "*"> =
  string extends TQuery
    ? TRow
    : TrimWhitespace<TQuery> extends "" | "*"
      ? TRow
      : TQuery extends `${string}*${string}` | `${string}(${string}`
        ? TRow
        : [SplitColumnTokens<TQuery>] extends [keyof TRow & string]
          ? Pick<TRow, SplitColumnTokens<TQuery> & keyof TRow>
          : TRow;

export class PostrustError extends Error {
  readonly details: string;
  readonly hint: string;
  readonly code: string;

  constructor(context: {
    message: string;
    details?: string | null;
    hint?: string | null;
    code?: string | null;
  }) {
    super(context.message);
    this.name = "PostgrestError";
    this.details = context.details ?? "";
    this.hint = context.hint ?? "";
    this.code = context.code ?? "";
  }
}

export type PostrustResponseSuccess<T> = {
  data: T;
  error: null;
  count: number | null;
  status: number;
  statusText: string;
};

export type PostrustResponseFailure = {
  data: null;
  error: PostrustError;
  count: null;
  status: number;
  statusText: string;
};

export type PostrustSingleResponse<T> = PostrustResponseSuccess<T> | PostrustResponseFailure;
export type PostrustMaybeSingleResponse<T> = PostrustSingleResponse<T | null>;
export type PostrustResponse<T> = PostrustSingleResponse<T[]>;

export type QueryResult<TQuery> = TQuery extends PromiseLike<infer U> ? U : never;
export type QueryData<TQuery> = TQuery extends PromiseLike<{ data: infer D }>
  ? Exclude<D, null>
  : never;
export type QueryError = PostrustError;

export type PostrustCountOption = "exact" | "planned" | "estimated";

export interface PostrustSelectOptions {
  head?: boolean;
  count?: PostrustCountOption;
}

export interface PostrustInsertOptions {
  count?: PostrustCountOption;
  defaultToNull?: boolean;
}

export interface PostrustUpsertOptions extends PostrustInsertOptions {
  onConflict?: string;
  ignoreDuplicates?: boolean;
}

export interface PostrustMutationOptions {
  count?: PostrustCountOption;
}

export interface PostrustRpcOptions {
  head?: boolean;
  get?: boolean;
  count?: PostrustCountOption;
}

type CardinalityMode = "many" | "single" | "maybeSingle" | "csv";

interface PostrustRequestState {
  method: "GET" | "HEAD" | "POST" | "PATCH" | "DELETE";
  baseUrl: string;
  path: string;
  schema: string;
  explicitSchema: boolean;
  params: URLSearchParams;
  headers: MiniProgramHeaders;
  prefers: string[];
  body: unknown;
  hasBody: boolean;
  cardinality: CardinalityMode;
  signal: AbortSignal | undefined;
  shouldThrowOnError: boolean;
  fetchImpl: FetchTransport;
  lsnTracker: CausalLsnTracker | undefined;
  getAuthHeaders: (() => Promise<Record<string, string>> | Record<string, string>) | undefined;
}

function formatFilterValue(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean" || typeof value === "number") return String(value);
  if (Array.isArray(value)) {
    const encoded = value.map((item) => {
      if (item === null) return "null";
      const s = String(item);
      if (/[,()"\\\s]/.test(s)) {
        return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
      }
      return s;
    });
    return `{${encoded.join(",")}}`;
  }
  return String(value);
}

function formatInList(values: readonly unknown[]): string {
  const items = values.map((item) => {
    if (item === null) return "null";
    if (typeof item === "number" || typeof item === "boolean") return String(item);
    const s = String(item);
    if (/[,()"\\\s]/.test(s)) {
      return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
    }
    return s;
  });
  return `(${items.join(",")})`;
}

/**
 * Strips whitespace outside double-quoted identifiers/aliases in a PostgREST/Postrust
 * `select` projection while preserving spaces inside `"..."` quotes.
 */
export function stripSelectWhitespaceOutsideQuotes(select: string): string {
  let out = "";
  let inQuotes = false;
  for (let i = 0; i < select.length; i += 1) {
    const ch = select[i]!;
    if (inQuotes) {
      out += ch;
      if (ch === "\\" && i + 1 < select.length) {
        out += select[i + 1]!;
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      out += ch;
      continue;
    }
    if (!/\s/.test(ch)) {
      out += ch;
    }
  }
  return out;
}

export class PostrustTransformBuilder<
  TSchema extends GenericSchema,
  TRow extends Record<string, unknown>,
  TResult,
> implements PromiseLike<PostrustSingleResponse<TResult>>
{
  public readonly state: PostrustRequestState;

  constructor(state: PostrustRequestState) {
    this.state = state;
  }

  select<TQuery extends string = "*", TProjected = SelectColumns<TRow, TQuery>>(
    columns?: TQuery,
  ): PostrustTransformBuilder<TSchema, TRow, TProjected[]> {
    const cleaned = stripSelectWhitespaceOutsideQuotes(columns ?? "*");
    this.state.params.set("select", cleaned || "*");
    this.state.prefers = this.state.prefers.filter((p) => !p.startsWith("return="));
    this.state.prefers.push("return=representation");
    return this as unknown as PostrustTransformBuilder<TSchema, TRow, TProjected[]>;
  }

  order(
    column: (keyof TRow & string) | (string & {}),
    options?: { ascending?: boolean; nullsFirst?: boolean; referencedTable?: string; foreignTable?: string },
  ): this {
    const asc = options?.ascending !== false ? "asc" : "desc";
    const nulls =
      options?.nullsFirst === undefined
        ? ""
        : options.nullsFirst
          ? ".nullsfirst"
          : ".nullslast";
    const tablePrefix = options?.referencedTable ?? options?.foreignTable;
    const key = tablePrefix ? `${tablePrefix}.order` : "order";
    const existing = this.state.params.get(key);
    const fragment = `${String(column)}.${asc}${nulls}`;
    this.state.params.set(key, existing ? `${existing},${fragment}` : fragment);
    return this;
  }

  limit(count: number, options?: { referencedTable?: string; foreignTable?: string }): this {
    const tablePrefix = options?.referencedTable ?? options?.foreignTable;
    const key = tablePrefix ? `${tablePrefix}.limit` : "limit";
    this.state.params.set(key, String(count));
    return this;
  }

  range(
    from: number,
    to: number,
    options?: { referencedTable?: string; foreignTable?: string },
  ): this {
    const tablePrefix = options?.referencedTable ?? options?.foreignTable;
    const offsetKey = tablePrefix ? `${tablePrefix}.offset` : "offset";
    const limitKey = tablePrefix ? `${tablePrefix}.limit` : "limit";
    this.state.params.set(offsetKey, String(from));
    this.state.params.set(limitKey, String(to - from + 1));
    return this;
  }

  abortSignal(signal: AbortSignal): this {
    this.state.signal = signal;
    return this;
  }

  retry(_enabled = true): this {
    // Single-attempt deterministic execution; retained for fluent RPC builder compatibility.
    return this;
  }

  single<TSingle = TResult extends Array<infer Item> ? Item : TResult>(): PostrustTransformBuilder<
    TSchema,
    TRow,
    TSingle
  > {
    this.state.cardinality = "single";
    this.state.headers.set("accept", "application/vnd.pgrst.object+json");
    return this as unknown as PostrustTransformBuilder<TSchema, TRow, TSingle>;
  }

  maybeSingle<
    TSingle = TResult extends Array<infer Item> ? Item : TResult,
  >(): PostrustTransformBuilder<TSchema, TRow, TSingle | null> {
    this.state.cardinality = "maybeSingle";
    if (this.state.method === "GET") {
      this.state.headers.set("accept", "application/json");
    } else {
      this.state.headers.set("accept", "application/vnd.pgrst.object+json");
    }
    return this as unknown as PostrustTransformBuilder<TSchema, TRow, TSingle | null>;
  }

  csv(): PostrustTransformBuilder<TSchema, TRow, string> {
    this.state.cardinality = "csv";
    this.state.headers.set("accept", "text/csv");
    return this as unknown as PostrustTransformBuilder<TSchema, TRow, string>;
  }

  returns<TOverride>(): PostrustTransformBuilder<TSchema, TRow, TOverride> {
    return this as unknown as PostrustTransformBuilder<TSchema, TRow, TOverride>;
  }

  throwOnError(): this {
    this.state.shouldThrowOnError = true;
    return this;
  }

  then<
    TResult1 = PostrustSingleResponse<TResult>,
    TResult2 = never,
  >(
    onfulfilled?: ((value: PostrustSingleResponse<TResult>) => TResult1 | PromiseLike<TResult1>) | null,
    onrejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
  ): Promise<TResult1 | TResult2> {
    return this.execute().then(onfulfilled, onrejected);
  }

  public async execute(): Promise<PostrustSingleResponse<TResult>> {
    try {
      throwIfAborted(this.state.signal);
      const dynamicAuth = this.state.getAuthHeaders ? await this.state.getAuthHeaders() : {};
      const finalHeaders = new MiniProgramHeaders();
      for (const [k, v] of Object.entries(dynamicAuth)) {
        finalHeaders.set(k, v);
      }
      this.state.headers.forEach((v, k) => finalHeaders.set(k, v));

      if (this.state.prefers.length > 0) {
        const existingPrefer = finalHeaders.get("prefer");
        const combined = existingPrefer
          ? `${existingPrefer},${this.state.prefers.join(",")}`
          : this.state.prefers.join(",");
        finalHeaders.set("prefer", combined);
      }

      if (this.state.explicitSchema || (this.state.schema && this.state.schema !== "public")) {
        const profileHeader =
          this.state.method === "GET" || this.state.method === "HEAD"
            ? "accept-profile"
            : "content-profile";
        finalHeaders.set(profileHeader, this.state.schema);
      }

      if (this.state.lsnTracker && !finalHeaders.has("x-supacloud-min-lsn")) {
        const minLsn = this.state.lsnTracker.currentLsn();
        if (minLsn) finalHeaders.set("x-supacloud-min-lsn", minLsn);
      }

      let bodyPayload: string | undefined;
      if (this.state.hasBody && this.state.method !== "GET" && this.state.method !== "HEAD") {
        if (!finalHeaders.has("content-type")) {
          finalHeaders.set("content-type", "application/json");
        }
        bodyPayload = JSON.stringify(this.state.body ?? {});
      }

      const qs = this.state.params.toString();
      const targetUrl = `${this.state.baseUrl}${this.state.path}${qs ? `?${qs}` : ""}`;

      const response = await this.state.fetchImpl(targetUrl, {
        method: this.state.method,
        headers: finalHeaders.toRecord(),
        ...(bodyPayload !== undefined ? { body: bodyPayload } : {}),
        ...(this.state.signal ? { signal: this.state.signal } : {}),
      });

      if (this.state.lsnTracker) {
        this.state.lsnTracker.observeHeaders((name) => response.headers.get(name));
      }

      let count: number | null = null;
      const contentRange = response.headers.get("content-range");
      if (contentRange !== null) {
        const rangeParts = contentRange.split("/");
        if (rangeParts.length > 1 && rangeParts[1] !== "*") {
          count = Number(rangeParts[1]);
        }
      }

      if (!response.ok) {
        const rawText = await response.text();
        let parsedErr: Record<string, unknown> | null = null;
        if (rawText) {
          try {
            const candidate = JSON.parse(rawText) as unknown;
            if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) {
              parsedErr = candidate as Record<string, unknown>;
            }
          } catch {
            // plain text upstream error
          }
        }
        if (
          this.state.cardinality === "maybeSingle" &&
          response.status === 406 &&
          parsedErr?.["code"] === "PGRST116" &&
          String(parsedErr["details"] ?? "").includes("0 rows")
        ) {
          return {
            data: null as unknown as TResult,
            error: null,
            count,
            status: 200,
            statusText: "OK",
          };
        }
        const pgError = new PostrustError({
          message:
            (typeof parsedErr?.["message"] === "string" ? parsedErr["message"] : null) ??
            (rawText || `HTTP ${response.status}`),
          details: typeof parsedErr?.["details"] === "string" ? parsedErr["details"] : null,
          hint: typeof parsedErr?.["hint"] === "string" ? parsedErr["hint"] : null,
          code: typeof parsedErr?.["code"] === "string" ? parsedErr["code"] : String(response.status),
        });
        if (this.state.shouldThrowOnError) throw pgError;
        return {
          data: null,
          error: pgError,
          count: null,
          status: response.status,
          statusText: response.statusText,
        };
      }

      let data: unknown = null;
      if (
        this.state.method !== "HEAD" &&
        response.status !== 204 &&
        !this.state.prefers.includes("return=minimal")
      ) {
        if (this.state.cardinality === "csv") {
          data = await response.text();
        } else {
          const text = await response.text();
          data = text.length === 0 ? null : (JSON.parse(text) as unknown);
        }
      }

      if (this.state.cardinality === "maybeSingle" && Array.isArray(data)) {
        if (data.length > 1) {
          const multipleErr = new PostrustError({
            message: "JSON object requested, multiple (or no) rows returned",
            details: `Results contain ${data.length} rows, application/vnd.pgrst.object+json requires 1 row`,
            code: "PGRST116",
          });
          if (this.state.shouldThrowOnError) throw multipleErr;
          return {
            data: null,
            error: multipleErr,
            count: null,
            status: 406,
            statusText: "Not Acceptable",
          };
        }
        data = data.length === 1 ? data[0] : null;
      } else if (this.state.cardinality === "single" && Array.isArray(data)) {
        if (data.length !== 1) {
          const singleErr = new PostrustError({
            message: "JSON object requested, multiple (or no) rows returned",
            details: `Results contain ${data.length} rows, application/vnd.pgrst.object+json requires 1 row`,
            code: "PGRST116",
          });
          if (this.state.shouldThrowOnError) throw singleErr;
          return {
            data: null,
            error: singleErr,
            count: null,
            status: 406,
            statusText: "Not Acceptable",
          };
        }
        data = data[0];
      }

      return {
        data: data as TResult,
        error: null,
        count,
        status: response.status,
        statusText: response.statusText,
      };
    } catch (error) {
      if (error instanceof PostrustError) {
        if (this.state.shouldThrowOnError) throw error;
        return { data: null, error, count: null, status: 0, statusText: "" };
      }
      const wrapped = new PostrustError({
        message:
          error instanceof Error
            ? `${error.name || "FetchError"}: ${error.message}`
            : String(error),
        details: error instanceof Error ? (error.stack ?? "") : "",
        hint: "",
        code: error instanceof Error && error.name === "AbortError" ? "20" : "",
      });
      if (this.state.shouldThrowOnError) throw wrapped;
      return { data: null, error: wrapped, count: null, status: 0, statusText: "" };
    }
  }
}

export class PostrustFilterBuilder<
  TSchema extends GenericSchema,
  TRow extends Record<string, unknown>,
  TResult,
> extends PostrustTransformBuilder<TSchema, TRow, TResult> {
  eq<TCol extends (keyof TRow & string) | (string & {})>(
    column: TCol,
    value: TCol extends keyof TRow ? TRow[TCol] : unknown,
  ): this {
    this.state.params.append(String(column), `eq.${formatFilterValue(value)}`);
    return this;
  }

  neq<TCol extends (keyof TRow & string) | (string & {})>(
    column: TCol,
    value: TCol extends keyof TRow ? TRow[TCol] : unknown,
  ): this {
    this.state.params.append(String(column), `neq.${formatFilterValue(value)}`);
    return this;
  }

  gt<TCol extends (keyof TRow & string) | (string & {})>(column: TCol, value: unknown): this {
    this.state.params.append(String(column), `gt.${formatFilterValue(value)}`);
    return this;
  }

  gte<TCol extends (keyof TRow & string) | (string & {})>(column: TCol, value: unknown): this {
    this.state.params.append(String(column), `gte.${formatFilterValue(value)}`);
    return this;
  }

  lt<TCol extends (keyof TRow & string) | (string & {})>(column: TCol, value: unknown): this {
    this.state.params.append(String(column), `lt.${formatFilterValue(value)}`);
    return this;
  }

  lte<TCol extends (keyof TRow & string) | (string & {})>(column: TCol, value: unknown): this {
    this.state.params.append(String(column), `lte.${formatFilterValue(value)}`);
    return this;
  }

  like<TCol extends (keyof TRow & string) | (string & {})>(column: TCol, pattern: string): this {
    this.state.params.append(String(column), `like.${pattern}`);
    return this;
  }

  ilike<TCol extends (keyof TRow & string) | (string & {})>(column: TCol, pattern: string): this {
    this.state.params.append(String(column), `ilike.${pattern}`);
    return this;
  }

  is<TCol extends (keyof TRow & string) | (string & {})>(
    column: TCol,
    value: boolean | null,
  ): this {
    this.state.params.append(String(column), `is.${value}`);
    return this;
  }

  in<TCol extends (keyof TRow & string) | (string & {})>(
    column: TCol,
    values: readonly unknown[],
  ): this {
    this.state.params.append(String(column), `in.${formatInList(values)}`);
    return this;
  }

  contains<TCol extends (keyof TRow & string) | (string & {})>(
    column: TCol,
    value: string | readonly unknown[] | Record<string, unknown>,
  ): this {
    const formatted =
      typeof value === "string"
        ? value
        : Array.isArray(value)
          ? formatFilterValue(value)
          : JSON.stringify(value);
    this.state.params.append(String(column), `cs.${formatted}`);
    return this;
  }

  containedBy<TCol extends (keyof TRow & string) | (string & {})>(
    column: TCol,
    value: string | readonly unknown[] | Record<string, unknown>,
  ): this {
    const formatted =
      typeof value === "string"
        ? value
        : Array.isArray(value)
          ? formatFilterValue(value)
          : JSON.stringify(value);
    this.state.params.append(String(column), `cd.${formatted}`);
    return this;
  }

  overlaps<TCol extends (keyof TRow & string) | (string & {})>(
    column: TCol,
    value: string | readonly unknown[],
  ): this {
    const formatted = typeof value === "string" ? value : formatFilterValue(value);
    this.state.params.append(String(column), `ov.${formatted}`);
    return this;
  }

  textSearch<TCol extends (keyof TRow & string) | (string & {})>(
    column: TCol,
    query: string,
    options?: { config?: string; type?: "plain" | "phrase" | "websearch" },
  ): this {
    const typePart =
      options?.type === "plain"
        ? "pl"
        : options?.type === "phrase"
          ? "ph"
          : options?.type === "websearch"
            ? "w"
            : "";
    const cfgPart = options?.config ? `(${options.config})` : "";
    this.state.params.append(String(column), `${typePart}fts${cfgPart}.${query}`);
    return this;
  }

  match(query: Record<string, unknown>): this {
    for (const [col, val] of Object.entries(query)) {
      this.state.params.append(col, `eq.${formatFilterValue(val)}`);
    }
    return this;
  }

  not<TCol extends (keyof TRow & string) | (string & {})>(
    column: TCol,
    operator: string,
    value: unknown,
  ): this {
    const formatted = operator === "in" && Array.isArray(value)
      ? formatInList(value)
      : formatFilterValue(value);
    this.state.params.append(String(column), `not.${operator}.${formatted}`);
    return this;
  }

  or(filters: string, options?: { referencedTable?: string; foreignTable?: string }): this {
    const prefix = options?.referencedTable ?? options?.foreignTable;
    const key = prefix ? `${prefix}.or` : "or";
    this.state.params.append(key, `(${filters})`);
    return this;
  }

  filter<TCol extends (keyof TRow & string) | (string & {})>(
    column: TCol,
    operator: string,
    value: unknown,
  ): this {
    this.state.params.append(String(column), `${operator}.${formatFilterValue(value)}`);
    return this;
  }
}

export class PostrustQueryBuilder<
  TSchema extends GenericSchema,
  TRelation extends GenericTable | GenericView,
> {
  constructor(
    public readonly config: {
      baseUrl: string;
      relationName: string;
      schema: string;
      explicitSchema: boolean;
      headers: Record<string, string>;
      fetchImpl: FetchTransport;
      lsnTracker: CausalLsnTracker | undefined;
      getAuthHeaders: (() => Promise<Record<string, string>> | Record<string, string>) | undefined;
    },
  ) {}

  public baseState(method: PostrustRequestState["method"]): PostrustRequestState {
    return {
      method,
      baseUrl: this.config.baseUrl,
      path: `/${encodeURIComponent(this.config.relationName)}`,
      schema: this.config.schema,
      explicitSchema: this.config.explicitSchema,
      params: new URLSearchParams(),
      headers: new MiniProgramHeaders(this.config.headers),
      prefers: [],
      body: undefined,
      hasBody: false,
      cardinality: "many",
      signal: undefined,
      shouldThrowOnError: false,
      fetchImpl: this.config.fetchImpl,
      lsnTracker: this.config.lsnTracker,
      getAuthHeaders: this.config.getAuthHeaders,
    };
  }

  select<
    TQuery extends string = "*",
    TProjected = SelectColumns<TRelation["Row"], TQuery>,
  >(
    columns?: TQuery,
    options?: PostrustSelectOptions,
  ): PostrustFilterBuilder<TSchema, TRelation["Row"], TProjected[]> {
    const state = this.baseState(options?.head ? "HEAD" : "GET");
    const cleaned = stripSelectWhitespaceOutsideQuotes(columns ?? "*");
    state.params.set("select", cleaned || "*");
    if (options?.count) {
      state.prefers.push(`count=${options.count}`);
    }
    return new PostrustFilterBuilder<TSchema, TRelation["Row"], TProjected[]>(state);
  }

  insert(
    values:
      | (TRelation extends GenericTable ? TRelation["Insert"] : Record<string, unknown>)
      | ReadonlyArray<TRelation extends GenericTable ? TRelation["Insert"] : Record<string, unknown>>,
    options?: PostrustInsertOptions,
  ): PostrustFilterBuilder<TSchema, TRelation["Row"], null> {
    const state = this.baseState("POST");
    state.body = values;
    state.hasBody = true;
    state.prefers.push("return=minimal");
    if (options?.defaultToNull === false) {
      state.prefers.push("missing=default");
    }
    if (options?.count) {
      state.prefers.push(`count=${options.count}`);
    }
    if (Array.isArray(values) && values.length > 0) {
      const colSet = new Set<string>();
      for (const row of values) {
        if (row && typeof row === "object") {
          for (const key of Object.keys(row)) colSet.add(`"${key}"`);
        }
      }
      if (colSet.size > 0) {
        state.params.set("columns", [...colSet].join(","));
      }
    }
    return new PostrustFilterBuilder<TSchema, TRelation["Row"], null>(state);
  }

  upsert(
    values:
      | (TRelation extends GenericTable ? TRelation["Insert"] : Record<string, unknown>)
      | ReadonlyArray<TRelation extends GenericTable ? TRelation["Insert"] : Record<string, unknown>>,
    options?: PostrustUpsertOptions,
  ): PostrustFilterBuilder<TSchema, TRelation["Row"], null> {
    const state = this.baseState("POST");
    state.body = values;
    state.hasBody = true;
    state.prefers.push(
      `resolution=${options?.ignoreDuplicates ? "ignore-duplicates" : "merge-duplicates"}`,
    );
    state.prefers.push("return=minimal");
    if (options?.onConflict !== undefined) {
      state.params.set("on_conflict", options.onConflict);
    }
    if (options?.defaultToNull === false) {
      state.prefers.push("missing=default");
    }
    if (options?.count) {
      state.prefers.push(`count=${options.count}`);
    }
    return new PostrustFilterBuilder<TSchema, TRelation["Row"], null>(state);
  }

  update(
    values: TRelation extends GenericTable ? TRelation["Update"] : Record<string, unknown>,
    options?: PostrustMutationOptions,
  ): PostrustFilterBuilder<TSchema, TRelation["Row"], null> {
    const state = this.baseState("PATCH");
    state.body = values;
    state.hasBody = true;
    state.prefers.push("return=minimal");
    if (options?.count) {
      state.prefers.push(`count=${options.count}`);
    }
    return new PostrustFilterBuilder<TSchema, TRelation["Row"], null>(state);
  }

  delete(options?: PostrustMutationOptions): PostrustFilterBuilder<TSchema, TRelation["Row"], null> {
    const state = this.baseState("DELETE");
    state.prefers.push("return=minimal");
    if (options?.count) {
      state.prefers.push(`count=${options.count}`);
    }
    return new PostrustFilterBuilder<TSchema, TRelation["Row"], null>(state);
  }
}

export interface CreatePostrustClientOptions<TSchemaName extends string = "public"> {
  url: string;
  schema?: TSchemaName;
  explicitSchema?: boolean;
  headers?: Record<string, string>;
  fetch?: FetchTransport;
  lsnTracker?: CausalLsnTracker;
  trackCausalLsn?: boolean;
  getAuthHeaders?: () => Promise<Record<string, string>> | Record<string, string>;
}

type SchemaRelations<TSchema extends GenericSchema> = TSchema["Tables"] &
  (TSchema["Views"] extends Record<string, GenericView> ? TSchema["Views"] : unknown);

export class SupaCloudPostrustClient<
  TDatabase = GenericDatabase,
  TSchemaName extends string & keyof Omit<TDatabase, "__InternalSupabase"> = "public" extends keyof Omit<
    TDatabase,
    "__InternalSupabase"
  >
    ? "public"
    : string & keyof Omit<TDatabase, "__InternalSupabase">,
  TSchema extends GenericSchema = TDatabase[TSchemaName] extends GenericSchema
    ? TDatabase[TSchemaName]
    : GenericSchema,
> {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly lsnTracker: CausalLsnTracker | undefined;
  public readonly schemaName: string;
  public readonly explicitSchema: boolean;
  public readonly fetchImpl: FetchTransport;
  public readonly getAuthHeaders:
    | (() => Promise<Record<string, string>> | Record<string, string>)
    | undefined;

  constructor(options: CreatePostrustClientOptions<TSchemaName>) {
    this.url = options.url.replace(/\/+$/, "");
    this.schemaName = options.schema ?? "public";
    this.explicitSchema = options.explicitSchema === true;
    this.headers = { ...(options.headers ?? {}) };
    this.fetchImpl = resolveFetchTransport(options.fetch);
    this.lsnTracker =
      options.trackCausalLsn === false
        ? undefined
        : (options.lsnTracker ?? createCausalLsnTracker());
    this.getAuthHeaders = options.getAuthHeaders;
  }

  schema<TNextSchema extends string>(
    schema: TNextSchema,
  ): SupaCloudPostrustClient<
    TDatabase,
    TNextSchema & string & keyof Omit<TDatabase, "__InternalSupabase">,
    TNextSchema extends keyof TDatabase
      ? TDatabase[TNextSchema] extends GenericSchema
        ? TDatabase[TNextSchema]
        : GenericSchema
      : GenericSchema
  > {
    return new SupaCloudPostrustClient({
      url: this.url,
      schema: schema as TNextSchema & string & keyof Omit<TDatabase, "__InternalSupabase">,
      explicitSchema: true,
      headers: this.headers,
      fetch: this.fetchImpl,
      ...(this.lsnTracker ? { lsnTracker: this.lsnTracker } : { trackCausalLsn: false }),
      ...(this.getAuthHeaders ? { getAuthHeaders: this.getAuthHeaders } : {}),
    });
  }

  from<
    TTableName extends string & keyof SchemaRelations<TSchema>,
    TRelation extends GenericTable | GenericView = SchemaRelations<TSchema>[TTableName] extends
      | GenericTable
      | GenericView
      ? SchemaRelations<TSchema>[TTableName]
      : GenericTable,
  >(relation: TTableName): PostrustQueryBuilder<TSchema, TRelation> {
    return new PostrustQueryBuilder<TSchema, TRelation>({
      baseUrl: this.url,
      relationName: relation,
      schema: this.schemaName,
      explicitSchema: this.explicitSchema,
      headers: this.headers,
      fetchImpl: this.fetchImpl,
      lsnTracker: this.lsnTracker,
      getAuthHeaders: this.getAuthHeaders,
    });
  }

  rpc<
    TFnName extends TSchema["Functions"] extends Record<string, GenericFunction>
      ? [keyof TSchema["Functions"]] extends [never]
        ? string
        : (string & keyof TSchema["Functions"]) | (string & {})
      : string,
    TFn extends GenericFunction = TSchema["Functions"] extends Record<string, GenericFunction>
      ? TFnName extends keyof TSchema["Functions"]
        ? TSchema["Functions"][TFnName]
        : GenericFunction
      : GenericFunction,
  >(
    fn: TFnName,
    args: Record<string, unknown> = {},
    options?: PostrustRpcOptions,
  ): PostrustFilterBuilder<
    TSchema,
    Record<string, unknown>,
    TFn["Returns"] extends undefined ? unknown : TFn["Returns"]
  > {
    const method = options?.head ? "HEAD" : options?.get ? "GET" : "POST";
    const params = new URLSearchParams();
    if (method === "HEAD" || method === "GET") {
      for (const [k, v] of Object.entries(args)) {
        if (v !== undefined) {
          params.set(k, Array.isArray(v) ? formatFilterValue(v) : String(v));
        }
      }
    }
    const prefers: string[] = [];
    if (options?.count) prefers.push(`count=${options.count}`);

    const state: PostrustRequestState = {
      method,
      baseUrl: this.url,
      path: `/rpc/${encodeURIComponent(String(fn))}`,
      schema: this.schemaName,
      explicitSchema: this.explicitSchema,
      params,
      headers: new MiniProgramHeaders(this.headers),
      prefers,
      body: method === "POST" ? args : undefined,
      hasBody: method === "POST",
      cardinality: "many",
      signal: undefined,
      shouldThrowOnError: false,
      fetchImpl: this.fetchImpl,
      lsnTracker: this.lsnTracker,
      getAuthHeaders: this.getAuthHeaders,
    };
    return new PostrustFilterBuilder(state);
  }
}

export function createPostrustClient<
  TDatabase = GenericDatabase,
  TSchemaName extends string & keyof Omit<TDatabase, "__InternalSupabase"> = "public" extends keyof Omit<
    TDatabase,
    "__InternalSupabase"
  >
    ? "public"
    : string & keyof Omit<TDatabase, "__InternalSupabase">,
>(
  options: CreatePostrustClientOptions<TSchemaName>,
): SupaCloudPostrustClient<TDatabase, TSchemaName> {
  return new SupaCloudPostrustClient<TDatabase, TSchemaName>(options);
}
