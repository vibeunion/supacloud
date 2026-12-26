import type {
  BaseRecord,
  ChatMessage,
  ChatProvider,
  DataProvider,
  FieldFilter,
  Filter,
  GetListResult,
  Pagination,
  Sort,
} from '@svadmin/core';
import { definedOptions } from '@svadmin/core/options';
import { withValidatedResponses, type DataTransport } from '@svadmin/core/schema';

export interface RestResourceContext {
  apiUrl: string;
  resource: string;
  meta?: Record<string, unknown>;
}

export interface RestListContext extends RestResourceContext {
  pagination: {
    current: number;
    pageSize: number;
    mode?: Pagination['mode'];
  };
  sorters: Sort[];
  filters: Filter[];
}

export type RestResourceMatcher = string | RegExp | ((resource: string) => boolean);

export interface RestResourceAdapter {
  match: RestResourceMatcher;
  resourcePath?: string | ((context: RestResourceContext) => string);
  buildListSearchParams?: (context: RestListContext) => URLSearchParams;
  parseListResponse?: (json: unknown, context: RestListContext) => unknown;
}

export interface RestDataProviderOptions {
  apiUrl: string;
  headers?: Record<string, string> | (() => Record<string, string>);
  updateMethod?: 'PATCH' | 'PUT';
  withCredentials?: boolean;
  resourceUrlMap?: Record<string, string>;
  parseListResponse?: (json: unknown, resource: string) => unknown;
  resourceAdapters?: readonly RestResourceAdapter[];
}

const DEFAULT_JSON_HEADERS: Record<string, string> = { 'Content-Type': 'application/json' };

type RequestOptions = Omit<RequestInit, 'headers'> & {
  headers?: Record<string, string>;
};

function mergeHeaders(...sources: Array<Record<string, string> | undefined>): Record<string, string> {
  const merged = new Map<string, readonly [name: string, value: string]>();
  for (const source of sources) {
    if (!source) continue;
    for (const [name, value] of Object.entries(source)) {
      merged.set(name.toLowerCase(), [name, value]);
    }
  }
  return Object.fromEntries(merged.values());
}

function resolveHeaders(opts: RestDataProviderOptions): Record<string, string> {
  const extra = typeof opts.headers === 'function' ? opts.headers() : (opts.headers ?? {});
  return mergeHeaders(DEFAULT_JSON_HEADERS, extra);
}

function matchesResource(matcher: RestResourceMatcher, resource: string): boolean {
  if (typeof matcher === 'string') return matcher === resource;
  if (typeof matcher === 'function') return matcher(resource);
  matcher.lastIndex = 0;
  return matcher.test(resource);
}

function resolveResourceAdapter(
  opts: RestDataProviderOptions,
  resource: string,
): RestResourceAdapter | undefined {
  return opts.resourceAdapters?.find((adapter) => matchesResource(adapter.match, resource));
}

function resolveResourceUrlWithAdapter(
  opts: RestDataProviderOptions,
  context: RestResourceContext,
  adapter: RestResourceAdapter | undefined,
): string {
  const configuredPath = typeof adapter?.resourcePath === 'function'
    ? adapter.resourcePath(context)
    : adapter?.resourcePath;
  const path = configuredPath ?? opts.resourceUrlMap?.[context.resource] ?? context.resource;
  return `${opts.apiUrl.replace(/\/$/, '')}/${path.replace(/^\//, '')}`;
}

function resolveResourceUrl(
  opts: RestDataProviderOptions,
  resource: string,
  meta?: Record<string, unknown>,
): string {
  const context: RestResourceContext = definedOptions({ apiUrl: opts.apiUrl, resource, meta });
  return resolveResourceUrlWithAdapter(opts, context, resolveResourceAdapter(opts, resource));
}

function encodeIdPathSegment(id: string | number): string {
  return encodeURIComponent(String(id));
}

function isSameOrigin(apiUrl: string, targetUrl: string): boolean {
  try {
    const api = new URL(apiUrl);
    const target = new URL(targetUrl, apiUrl.endsWith('/') ? apiUrl : `${apiUrl}/`);
    return api.origin === target.origin;
  } catch {
    return false;
  }
}

function serializeQueryValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  const serialized = JSON.stringify(value);
  return serialized === undefined ? String(value) : serialized;
}

function appendQuery(params: URLSearchParams, query?: Record<string, unknown>): void {
  if (!query) return;
  for (const [name, value] of Object.entries(query)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) params.append(name, serializeQueryValue(item));
      continue;
    }
    params.set(name, serializeQueryValue(value));
  }
}

function appendSorters(params: URLSearchParams, sorters?: Sort[]): void {
  if (!sorters?.length) return;
  params.set('_sort', sorters.map((sorter) => sorter.field).join(','));
  params.set('_order', sorters.map((sorter) => sorter.order).join(','));
}

function filterParamName(filter: FieldFilter): string {
  if (filter.operator === 'eq') return filter.field;
  if (filter.operator === 'contains') return `${filter.field}_like`;
  return `${filter.field}_${filter.operator}`;
}

function filterParamValue(filter: FieldFilter): string {
  if (filter.operator === 'null' || filter.operator === 'nnull') return 'true';
  if (Array.isArray(filter.value)) {
    return filter.value.map(serializeQueryValue).join(',');
  }
  return serializeQueryValue(filter.value);
}

function appendFilters(params: URLSearchParams, filters?: Filter[]): void {
  if (!filters?.length) return;
  let hasLogicalFilter = false;
  for (const filter of filters) {
    if ('field' in filter) {
      params.append(filterParamName(filter), filterParamValue(filter));
    } else {
      hasLogicalFilter = true;
    }
  }
  if (hasLogicalFilter) params.set('_filters', JSON.stringify(filters));
}

function buildDefaultListSearchParams(context: RestListContext): URLSearchParams {
  const params = new URLSearchParams();
  params.set('_page', String(context.pagination.current));
  params.set('_limit', String(context.pagination.pageSize));
  appendSorters(params, context.sorters);
  appendFilters(params, context.filters);
  return params;
}

function buildCustomUrl(
  url: string,
  apiUrl: string,
  query?: Record<string, unknown>,
  sorters?: Sort[],
  filters?: Filter[],
): string {
  const parsed = new URL(url, apiUrl.endsWith('/') ? apiUrl : `${apiUrl}/`);
  appendQuery(parsed.searchParams, query);
  appendSorters(parsed.searchParams, sorters);
  appendFilters(parsed.searchParams, filters);
  return parsed.toString();
}

async function parseResponse(response: Response): Promise<unknown> {
  if (response.status === 204 || response.status === 205) return undefined;
  const contentLength = response.headers?.get('content-length');
  if (contentLength?.trim() === '0') return undefined;
  const body = await response.text();
  if (!body || body.trim() === '') return undefined;
  return JSON.parse(body);
}

async function request(
  url: string,
  headers: Record<string, string>,
  init?: RequestOptions,
  withCredentials?: boolean,
): Promise<unknown> {
  const fetchInit: RequestInit = { ...init, headers: mergeHeaders(headers, init?.headers) };
  if (withCredentials) {
    fetchInit.credentials = 'include';
  }
  const response = await fetch(url, fetchInit);
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`HTTP ${response.status}: ${response.statusText}${body ? ` — ${body}` : ''}`);
  }
  return parseResponse(response);
}

function normalizeObjectListResponse(
  response: Record<string, unknown>,
  recordsKey: 'items' | 'data',
): unknown {
  const { [recordsKey]: rawRecords, ...metadata } = response;
  return {
    ...metadata,
    data: rawRecords,
    total: response['total'] !== undefined
      ? response['total']
      : Array.isArray(rawRecords)
        ? rawRecords.length
        : undefined,
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function defaultParseListResponse(json: unknown): unknown {
  if (Array.isArray(json)) {
    return { data: json, total: json.length };
  }
  if (isObject(json) && Array.isArray(json['items'])) {
    return normalizeObjectListResponse(json, 'items');
  }
  if (isObject(json) && Array.isArray(json['data'])) {
    return normalizeObjectListResponse(json, 'data');
  }
  return json;
}

export function createRestDataProvider(opts: RestDataProviderOptions): DataProvider {
  const { apiUrl, updateMethod = 'PATCH', withCredentials = false } = opts;

  const transport: DataTransport = {
    getApiUrl: () => apiUrl,

    async getList({ resource, pagination, sorters, filters, meta }) {
      const { current = 1, pageSize = 10 } = pagination ?? {};
      const context: RestListContext = definedOptions({
        apiUrl,
        resource,
        meta,
        pagination: { current, pageSize, mode: pagination?.mode },
        sorters: sorters ?? [],
        filters: filters ?? [],
      });
      const adapter = resolveResourceAdapter(opts, resource);
      const params = adapter?.buildListSearchParams?.(context) ?? buildDefaultListSearchParams(context);
      const baseUrl = resolveResourceUrlWithAdapter(opts, context, adapter);
      const query = params.toString();
      const url = query ? `${baseUrl}?${query}` : baseUrl;
      const json = await request(url, resolveHeaders(opts), undefined, withCredentials);

      if (adapter?.parseListResponse) {
        return adapter.parseListResponse(json, context);
      }
      if (opts.parseListResponse) {
        return opts.parseListResponse(json, resource);
      }
      return defaultParseListResponse(json);
    },

    async getOne({ resource, id, meta }) {
      const baseUrl = resolveResourceUrl(opts, resource, meta);
      const data = await request(`${baseUrl}/${encodeIdPathSegment(id)}`, resolveHeaders(opts), undefined, withCredentials);
      return { data };
    },

    async create({ resource, variables, meta }) {
      const baseUrl = resolveResourceUrl(opts, resource, meta);
      const data = await request(baseUrl, resolveHeaders(opts), {
        method: 'POST',
        body: JSON.stringify(variables),
      }, withCredentials);
      return { data };
    },

    async update({ resource, id, variables, meta }) {
      const baseUrl = resolveResourceUrl(opts, resource, meta);
      const data = await request(`${baseUrl}/${encodeIdPathSegment(id)}`, resolveHeaders(opts), {
        method: updateMethod,
        body: JSON.stringify(variables),
      }, withCredentials);
      return { data };
    },

    async deleteOne({ resource, id, meta }) {
      const baseUrl = resolveResourceUrl(opts, resource, meta);
      const data = await request(`${baseUrl}/${encodeIdPathSegment(id)}`, resolveHeaders(opts), {
        method: 'DELETE',
      }, withCredentials);
      return { data: data === undefined ? { id } : data };
    },

    async getMany({ resource, ids, meta }) {
      const baseUrl = resolveResourceUrl(opts, resource, meta);
      const params = ids.map((id) => `id=${encodeURIComponent(String(id))}`).join('&');
      const data = await request(`${baseUrl}?${params}`, resolveHeaders(opts), undefined, withCredentials);
      return { data };
    },

    async createMany({ resource, variables, meta }) {
      const baseUrl = resolveResourceUrl(opts, resource, meta);
      const results = await Promise.all(
        variables.map((vars) =>
          request(baseUrl, resolveHeaders(opts), {
            method: 'POST',
            body: JSON.stringify(vars),
          }, withCredentials),
        ),
      );
      return { data: results };
    },

    async updateMany({ resource, ids, variables, meta }) {
      const baseUrl = resolveResourceUrl(opts, resource, meta);
      const results = await Promise.all(
        ids.map((id) =>
          request(`${baseUrl}/${encodeIdPathSegment(id)}`, resolveHeaders(opts), {
            method: updateMethod,
            body: JSON.stringify(variables),
          }, withCredentials),
        ),
      );
      return { data: results };
    },

    async deleteMany({ resource, ids, meta }) {
      const baseUrl = resolveResourceUrl(opts, resource, meta);
      const results = await Promise.all(
        ids.map((id) =>
          request(`${baseUrl}/${encodeIdPathSegment(id)}`, resolveHeaders(opts), {
            method: 'DELETE',
          }, withCredentials).then((data) => (data === undefined ? { id } : data)),
        ),
      );
      return { data: results };
    },

    async custom({ url, method, payload, query, headers, sorters, filters }) {
      const requestUrl = buildCustomUrl(url, apiUrl, query, sorters, filters);
      const sameOrigin = isSameOrigin(apiUrl, requestUrl);
      const providerHeaders = resolveHeaders(opts);
      const requestHeaders = mergeHeaders(
        sameOrigin ? providerHeaders : DEFAULT_JSON_HEADERS,
        headers,
      );
      const data = await request(requestUrl, requestHeaders, definedOptions({
        method: method.toUpperCase(),
        body: payload === undefined ? undefined : JSON.stringify(payload),
      }), withCredentials && sameOrigin);
      return { data };
    },
  };
  return withValidatedResponses(transport);
}

function toRecord(value: object): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) result[key] = item;
  return result;
}

function isBaseRecord(value: unknown): value is BaseRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function providerRecords<TData extends BaseRecord>(records: BaseRecord[]): TData[] {
  return records as unknown as TData[];
}

interface ContractProjectionMeta {
  contractKeys?: unknown;
  idFrom?: unknown;
  stringifyComplex?: unknown;
}

function projectContractRecords<TData extends BaseRecord>(
  records: TData[],
  meta: Record<string, unknown> | undefined,
): TData[] {
  const projection = meta?.["contractProjection"];
  if (!projection || typeof projection !== "object") return records;
  const config = projection as ContractProjectionMeta;
  if (!Array.isArray(config.contractKeys)) return records;
  const keys = config.contractKeys;
  const idFrom = typeof config.idFrom === "string" ? config.idFrom : undefined;
  const stringifyComplex = config.stringifyComplex === true;

  return records.map((record) => {
    const source = toRecord(record);
    const projected: Record<string, unknown> = {};
    for (const key of keys) {
      if (typeof key !== "string") continue;
      let value = source[key];
      if (value === undefined) continue;
      if (stringifyComplex && value !== null && typeof value === "object") {
        try { value = JSON.stringify(value); } catch { value = null; }
      }
      projected[key] = value;
    }
    if (idFrom !== undefined) {
      const identity = source[idFrom];
      projected.id = typeof identity === "string" ? identity : String(identity ?? "");
    }
    return projected as TData;
  });
}

const getApiUrl = () => {
  if (typeof window === 'undefined') return 'http://localhost:9090';
  return window.location.origin;
};

function parseNamedListEnvelope<TData extends BaseRecord>(
  payload: unknown,
  context: RestListContext,
  recordKey: string,
): GetListResult<TData> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error(`Invalid list response for ${context.resource}. Expected an object containing ${recordKey}.`);
  }

  const response = toRecord(payload);
  const applicationError = typeof response.error === 'string'
    ? response.error
    : typeof response.message === 'string'
      ? response.message
      : undefined;
  if (applicationError) throw new Error(applicationError);

  const records = response[recordKey];
  if (!Array.isArray(records)) {
    throw new Error(`Invalid list response for ${context.resource}. Expected an object containing ${recordKey}.`);
  }
  if (!records.every(isBaseRecord)) {
    throw new Error(`Invalid list response for ${context.resource}. Expected object records.`);
  }

  const metadata = Object.fromEntries(
    Object.entries(response).filter(([key]) => key !== recordKey),
  );
  return {
    ...metadata,
    data: projectContractRecords(providerRecords<TData>(records), context.meta),
    total: typeof response.total === 'number' ? response.total : records.length,
  };
}

function namedEnvelopeAdapter(
  match: RestResourceAdapter['match'],
  recordKey: string,
): RestResourceAdapter {
  return {
    match,
    parseListResponse: (payload, context) =>
      parseNamedListEnvelope(payload, context, recordKey),
  };
}

const tableRowsAdapter: RestResourceAdapter = {
  match: /^v1\/projects\/[^/]+\/database\/tables\/[^/]+\/[^/]+\/rows$/,
  parseListResponse: <TData extends BaseRecord>(payload: unknown, context: RestListContext) => {
    const normalized = parseNamedListEnvelope<TData>(payload, context, 'data');
    const identityKey = context.meta?.tableRowIdentityKey;
    if (identityKey === undefined) return normalized;
    if (typeof identityKey !== 'string' || identityKey.length === 0) {
      throw new Error(`Invalid table row identity metadata for ${context.resource}.`);
    }
    if (normalized.data.some((record) => !record || typeof record !== 'object' || Array.isArray(record))) {
      throw new Error(`Invalid table row response for ${context.resource}. Expected object records.`);
    }

    const offset = (context.pagination.current - 1) * context.pagination.pageSize;
    return {
      ...normalized,
      data: projectContractRecords(normalized.data.map((record, index) => ({
        ...record,
        [identityKey]: `${context.resource}:${offset + index}`,
      })), context.meta),
    };
  },
};

const resourceAdapters: readonly RestResourceAdapter[] = [
  tableRowsAdapter,
  namedEnvelopeAdapter(
    (resource) => /^v1\/projects\/[^/]+\/database\/tables$/.test(resource),
    'data',
  ),
  namedEnvelopeAdapter(
    (resource) => resource === 'auth/users' || resource.endsWith('/auth/users'),
    'users',
  ),
  namedEnvelopeAdapter(
    (resource) => resource === 'frontend/deployments' || resource.endsWith('/frontend/deployments'),
    'deployments',
  ),
  namedEnvelopeAdapter(
    (resource) => resource.includes('/functions/') && resource.endsWith('/logs'),
    'logs',
  ),
];

export const dataProvider = createRestDataProvider({
  apiUrl: getApiUrl(),
  withCredentials: true,
  resourceAdapters,
});

export const chatProvider: ChatProvider = {
  async *sendMessage(messages: ChatMessage[], options?: { signal?: AbortSignal }): AsyncGenerator<string, void, unknown> {
    try {
      const res = await fetch(`${getApiUrl()}/v1/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          model: 'gpt-4o-mini',
          messages: messages.map((m) => ({ role: m.role, content: m.parts?.map((p) => ("text" in p ? p.text : "")).join("") ?? "" })),
          stream: true,
        }),
        signal: options?.signal,
        credentials: 'include',
      });

      if (!res.ok) throw new Error('Chat API returned an error: ' + res.statusText);
      const reader = res.body?.getReader();
      const decoder = new TextDecoder();

      if (!reader) {
        const fallback: unknown = await res.json().catch(() => null);
        const fallbackRecord = fallback !== null && typeof fallback === "object" && !Array.isArray(fallback)
          ? toRecord(fallback)
          : {};
        const choices = isUnknownArray(fallbackRecord.choices) ? fallbackRecord.choices : [];
        const firstChoice = choices[0];
        const choiceRecord = firstChoice !== null && typeof firstChoice === "object" && !Array.isArray(firstChoice)
          ? toRecord(firstChoice)
          : {};
        const message = choiceRecord.message;
        const messageRecord = message !== null && typeof message === "object" && !Array.isArray(message)
          ? toRecord(message)
          : {};
        const content = typeof messageRecord.content === "string" ? messageRecord.content : undefined;
        if (content) {
          yield content;
          return;
        }
        throw new Error('No readable stream');
      }

      let buffered: string = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffered += decoder.decode(value, { stream: true });
        const lines = buffered.split('\n');
        buffered = lines.pop() ?? "";

        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:') || trimmed === 'data: [DONE]') continue;
          const payload = trimmed.slice(5).trim();
          if (!payload || payload === '[DONE]') continue;
          try {
            const data: unknown = JSON.parse(payload);
            const dataRecord = data !== null && typeof data === "object" && !Array.isArray(data)
              ? toRecord(data)
              : {};
            const dataChoices = isUnknownArray(dataRecord.choices) ? dataRecord.choices : [];
            const delta = dataChoices[0];
            const deltaRecord = delta !== null && typeof delta === "object" && !Array.isArray(delta)
              ? toRecord(delta)
              : {};
            const contentRecord = deltaRecord.delta;
            const content = contentRecord !== null && typeof contentRecord === "object" && !Array.isArray(contentRecord)
              ? toRecord(contentRecord).content
              : undefined;
            if (typeof content === "string") {
              yield content;
            }
          } catch {
            // Ignore malformed stream fragments.
          }
        }
      }

      buffered += decoder.decode();
      const tail = buffered.trim();
      if (tail.startsWith('data:') && tail !== 'data: [DONE]') {
        const payload = tail.slice(5).trim();
        if (payload && payload !== '[DONE]') {
          try {
            const data: unknown = JSON.parse(payload);
            const dataRecord = data !== null && typeof data === "object" && !Array.isArray(data)
              ? toRecord(data)
              : {};
            const dataChoices = isUnknownArray(dataRecord.choices) ? dataRecord.choices : [];
            const delta = dataChoices[0];
            const deltaRecord = delta !== null && typeof delta === "object" && !Array.isArray(delta)
              ? toRecord(delta)
              : {};
            const contentRecord = deltaRecord.delta;
            const content = contentRecord !== null && typeof contentRecord === "object" && !Array.isArray(contentRecord)
              ? toRecord(contentRecord).content
              : undefined;
            if (typeof content === "string") {
              yield content;
            }
          } catch {
            // Ignore malformed tail payload.
          }
        }
      }
    } catch (error: unknown) {
      if (error instanceof Error && error.name === 'AbortError') return;
      const message = error instanceof Error ? error.message : String(error);
      yield `\n\n*(Error: ${message})*`;
    }
  },
};
