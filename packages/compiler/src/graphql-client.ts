/** Appended to the generated SDK; browser consumers need only the platform fetch API. */
export const GRAPHQL_CLIENT_SOURCE = `
export interface GraphqlClientOptions {
  /** Project base URL, not the management API URL. HTTPS is required outside loopback. */
  url: string;
  /** Public project key only. Never put a service-role or management key in a browser. */
  publishableKey?: string;
  /** Resolved on every request so session refresh and logout are observed. */
  getAccessToken?: () => string | null | undefined | Promise<string | null | undefined>;
  /** Optional causal WAL LSN provider (e.g. RealtimeInvalidationBridge.latestLsn) forwarded as x-supacloud-min-lsn. */
  getMinLsn?: () => string | null | undefined;
  /** Send the persisted-operation SHA with the full document. Public /graphql/v1 is Postrust Hasura; the extension is not a second runtime. */
  persistedOperations?: boolean;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
}

export interface GraphqlRequestOptions {
  signal?: AbortSignal;
  /** Overrides getMinLsn for this request to enforce causal read-replica freshness. */
  minLsn?: string | null;
}

export interface GraphqlOperationMetadata {
  name: string;
  sha256: string;
}

export class GraphqlRequestError extends Error {
  constructor(
    public readonly code: "http" | "graphql" | "invalid-response",
    message: string,
    public readonly status?: number,
    public readonly errors?: readonly unknown[],
  ) {
    super(message);
    this.name = "GraphqlRequestError";
  }
}

export function createGraphqlClient(options: GraphqlClientOptions) {
  const endpoint = new URL(options.url);
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(endpoint.hostname);
  if (endpoint.protocol !== "https:" && !(endpoint.protocol === "http:" && loopback)) {
    throw new Error("GraphQL requires HTTPS outside loopback development.");
  }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error("GraphQL project URLs must not contain credentials, query parameters or fragments.");
  }
  endpoint.pathname = endpoint.pathname.replace(/\\/$/, "") + "/graphql/v1";
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  return getSdk<GraphqlRequestOptions>(async (
    query: string,
    variables?: unknown,
    request?: GraphqlRequestOptions,
    operation?: GraphqlOperationMetadata,
  ): Promise<unknown> => {
    const headers = new Headers({ "Content-Type": "application/json", Accept: "application/json" });
    if (options.publishableKey) headers.set("apikey", options.publishableKey);
    const token = await options.getAccessToken?.();
    if (token) headers.set("Authorization", "Bearer " + token);
    const minLsn = (request?.minLsn ?? options.getMinLsn?.())?.trim();
    if (minLsn) headers.set("x-supacloud-min-lsn", minLsn);
    const response = await fetcher(endpoint.toString(), {
      method: "POST",
      headers,
      body: JSON.stringify({
        query,
        variables,
        ...(operation?.name ? { operationName: operation.name } : {}),
        ...(options.persistedOperations === false || !operation?.sha256 ? {} : {
          extensions: {
            persistedQuery: { version: 1, sha256Hash: operation.sha256 },
          },
        }),
      }),
      ...(request?.signal ? { signal: request.signal } : {}),
      redirect: "error",
    });
    if (!response.ok) {
      throw new GraphqlRequestError("http", "GraphQL HTTP request failed (" + response.status + ").", response.status);
    }
    let envelope: unknown;
    try {
      envelope = await response.json();
    } catch {
      throw new GraphqlRequestError("invalid-response", "GraphQL returned invalid JSON.", response.status);
    }
    if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) {
      throw new GraphqlRequestError("invalid-response", "GraphQL returned an invalid envelope.", response.status);
    }
    if ("errors" in envelope) {
      if (!Array.isArray(envelope.errors)) {
        throw new GraphqlRequestError("invalid-response", "GraphQL returned invalid errors.", response.status);
      }
      if (envelope.errors.length > 0) {
        throw new GraphqlRequestError("graphql", "GraphQL query failed.", response.status, envelope.errors);
      }
    }
    if (!("data" in envelope) || !envelope.data || typeof envelope.data !== "object" || Array.isArray(envelope.data)) {
      throw new GraphqlRequestError("invalid-response", "GraphQL returned no result object.", response.status);
    }
    // The operation-specific parser in getSdk validates selected field values.
    return envelope.data;
  });
}
`;
