import type { FetchTransport } from "./bounded-rpc-fetch.js";
import { SupaCloudFunctionsInvokeClient } from "./functions-client.js";
import {
  createCausalLsnTracker,
  MiniProgramHeaders,
  type CausalLsnTracker,
} from "./miniprogram/fetch.js";
import type { MiniProgramWebSocketConstructor } from "./miniprogram/websocket.js";
import {
  SupaCloudPostrustClient,
  type GenericDatabase,
  type GenericFunction,
  type GenericSchema,
  type GenericTable,
  type GenericView,
  type PostrustFilterBuilder,
  type PostrustQueryBuilder,
  type PostrustRpcOptions,
} from "./postrust-client.js";
import {
  createRealtimeAdapter,
  WebSocketRealtimeTransport,
  type RealtimeChannelConfig,
  type RealtimeTransport,
  type RealtimeWebSocketConstructor,
  type SupaCloudRealtimeAdapter,
  type SupaCloudRealtimeChannel,
} from "./realtime.js";
import { resolveFetchTransport } from "./runtime-compat.js";
import {
  SupaCloudSessionAuthClient,
  type SupaCloudAuthLockFunc,
  type SupaCloudAuthStorage,
} from "./session-auth.js";
import { SupaCloudStorageClient } from "./storage-client.js";

export interface SupaCloudDataClientOptions<TSchemaName extends string = "public"> {
  db?: {
    schema?: TSchemaName;
  };
  auth?: {
    autoRefreshToken?: boolean;
    storageKey?: string;
    persistSession?: boolean;
    detectSessionInUrl?: boolean;
    storage?: SupaCloudAuthStorage;
    flowType?: "pkce" | "implicit";
    lock?: SupaCloudAuthLockFunc;
    debug?: boolean;
    realm?: string;
    clientId?: string;
    oidcRouteStyle?: "realm" | "gateway";
  };
  realtime?: {
    transport?: MiniProgramWebSocketConstructor | unknown;
    realtimeTransport?: RealtimeTransport;
    headers?: Record<string, string>;
    params?: Record<string, unknown>;
  };
  global?: {
    fetch?: FetchTransport;
    headers?: Record<string, string>;
  };
  accessToken?: () => Promise<string | null>;
  projectRef?: string;
  realm?: string;
  lsnTracker?: CausalLsnTracker;
  trackCausalLsn?: boolean;
}

type DefaultSchemaName<TDatabase> = "public" extends string &
  keyof Omit<TDatabase, "__InternalSupabase">
  ? "public"
  : string & keyof Omit<TDatabase, "__InternalSupabase">;

type ResolveSchema<TDatabase, TSchemaName extends string> = TSchemaName extends keyof TDatabase
  ? TDatabase[TSchemaName] extends GenericSchema
    ? TDatabase[TSchemaName]
    : GenericSchema
  : GenericSchema;

type SchemaRelations<TSchema extends GenericSchema> = TSchema["Tables"] &
  (TSchema["Views"] extends Record<string, GenericView> ? TSchema["Views"] : unknown);

export class SupaCloudDataClient<
  TDatabase = GenericDatabase,
  TSchemaName extends string & keyof Omit<TDatabase, "__InternalSupabase"> = DefaultSchemaName<TDatabase>,
  TSchema extends GenericSchema = ResolveSchema<TDatabase, TSchemaName>,
> {
  readonly supabaseUrl: string;
  readonly supabaseKey: string;
  readonly auth: SupaCloudSessionAuthClient;
  readonly rest: SupaCloudPostrustClient<TDatabase, TSchemaName, TSchema>;
  readonly functions: SupaCloudFunctionsInvokeClient;
  readonly storage: SupaCloudStorageClient;
  readonly realtime: SupaCloudRealtimeAdapter;
  readonly lsnTracker: CausalLsnTracker;

  public readonly activeChannels = new Set<SupaCloudRealtimeChannel>();

  constructor(
    projectUrl: string,
    publishableKey: string,
    options: SupaCloudDataClientOptions<TSchemaName> = {},
  ) {
    const trimmedUrl = projectUrl?.trim().replace(/\/+$/, "") ?? "";
    const trimmedKey = publishableKey?.trim() ?? "";
    if (!trimmedUrl) throw new Error("projectUrl is required.");
    if (!trimmedKey) throw new Error("publishableKey is required.");

    this.supabaseUrl = trimmedUrl;
    this.supabaseKey = trimmedKey;
    this.lsnTracker = options.lsnTracker ?? createCausalLsnTracker();

    const fetchImpl = resolveFetchTransport(options.global?.fetch);
    const callerHeaders = new MiniProgramHeaders(options.global?.headers);
    const hasCallerAuthorization = callerHeaders.has("authorization");
    if (!callerHeaders.has("apikey")) {
      callerHeaders.set("apikey", trimmedKey);
    }
    if (options.projectRef && !callerHeaders.has("x-supacloud-project-ref")) {
      callerHeaders.set("x-supacloud-project-ref", options.projectRef);
    }
    const baseHeaders = callerHeaders.toRecord();

    this.auth = new SupaCloudSessionAuthClient({
      url: `${trimmedUrl}/auth/v1`,
      apikey: trimmedKey,
      headers: baseHeaders,
      fetch: fetchImpl,
      ...(options.auth?.storageKey ? { storageKey: options.auth.storageKey } : {}),
      ...(options.auth?.storage ? { storage: options.auth.storage } : {}),
      ...(options.auth?.autoRefreshToken !== undefined
        ? { autoRefreshToken: options.auth.autoRefreshToken }
        : {}),
      ...(options.auth?.persistSession !== undefined
        ? { persistSession: options.auth.persistSession }
        : {}),
      ...(options.auth?.detectSessionInUrl !== undefined
        ? { detectSessionInUrl: options.auth.detectSessionInUrl }
        : {}),
      ...(options.auth?.flowType ? { flowType: options.auth.flowType } : {}),
      ...(options.auth?.lock ? { lock: options.auth.lock } : {}),
      ...(options.auth?.realm ?? options.realm ?? options.projectRef
        ? { realm: (options.auth?.realm ?? options.realm ?? options.projectRef)! }
        : {}),
      ...(options.auth?.clientId ? { clientId: options.auth.clientId } : {}),
      ...(options.auth?.oidcRouteStyle ? { oidcRouteStyle: options.auth.oidcRouteStyle } : {}),
    });

    const getAuthHeaders = async (): Promise<Record<string, string>> => {
      const bag = new MiniProgramHeaders(baseHeaders);
      if (options.accessToken) {
        const customTok = await options.accessToken();
        if (customTok) {
          bag.set("authorization", `Bearer ${customTok}`);
          return bag.toRecord();
        }
      }
      const sessionTok = await this.auth.resolveAccessToken();
      if (sessionTok) {
        bag.set("authorization", `Bearer ${sessionTok}`);
      } else if (!hasCallerAuthorization) {
        bag.set("authorization", `Bearer ${trimmedKey}`);
      }
      return bag.toRecord();
    };

    const schemaName = (options.db?.schema ?? ("public" as TSchemaName));
    this.rest = new SupaCloudPostrustClient<TDatabase, TSchemaName, TSchema>({
      url: `${trimmedUrl}/rest/v1`,
      schema: schemaName,
      headers: baseHeaders,
      fetch: fetchImpl,
      lsnTracker: this.lsnTracker,
      trackCausalLsn: options.trackCausalLsn !== false,
      getAuthHeaders,
    });

    this.functions = new SupaCloudFunctionsInvokeClient({
      url: `${trimmedUrl}/functions/v1`,
      headers: baseHeaders,
      fetch: fetchImpl,
      getAuthHeaders,
    });

    this.storage = new SupaCloudStorageClient({
      url: `${trimmedUrl}/storage/v1`,
      headers: baseHeaders,
      fetch: fetchImpl,
      getAuthHeaders,
    });

    const wsCtor =
      typeof options.realtime?.transport === "function"
        ? (options.realtime.transport as RealtimeWebSocketConstructor)
        : typeof globalThis.WebSocket === "function"
          ? (globalThis.WebSocket as unknown as RealtimeWebSocketConstructor)
          : undefined;
    const defaultTransport: RealtimeTransport | undefined =
      options.realtime?.realtimeTransport ??
      (wsCtor
        ? new WebSocketRealtimeTransport({
            url: trimmedUrl,
            apikey: trimmedKey,
            ...(options.realtime?.headers ? { headers: options.realtime.headers } : {}),
            ...(options.realtime?.params ? { params: options.realtime.params } : {}),
            getAccessToken: () => this.auth.resolveAccessToken(),
            WebSocketImpl: wsCtor,
          })
        : undefined);

    this.realtime = createRealtimeAdapter({
      ...(defaultTransport ? { transport: defaultTransport } : {}),
      ...(options.projectRef ? { projectRef: options.projectRef } : {}),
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
    return this.rest.from(relation);
  }

  schema<TNextSchema extends string>(
    schema: TNextSchema,
  ): SupaCloudPostrustClient<
    TDatabase,
    TNextSchema & string & keyof Omit<TDatabase, "__InternalSupabase">,
    ResolveSchema<TDatabase, TNextSchema>
  > {
    return this.rest.schema(schema);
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
    return this.rest.rpc(fn, args, options);
  }

  channel(
    name: string,
    opts?: RealtimeChannelConfig | { config?: RealtimeChannelConfig },
  ): SupaCloudRealtimeChannel {
    const resolvedConfig: RealtimeChannelConfig | undefined =
      opts && "config" in opts ? opts.config : (opts as RealtimeChannelConfig | undefined);
    const ch = this.realtime.channel(name, resolvedConfig);
    this.activeChannels.add(ch);
    return ch;
  }

  getChannels(): SupaCloudRealtimeChannel[] {
    return [...this.activeChannels];
  }

  async removeChannel(channel: SupaCloudRealtimeChannel): Promise<"ok" | "timed out" | "error"> {
    this.activeChannels.delete(channel);
    return channel.unsubscribe();
  }

  async removeAllChannels(): Promise<Array<"ok" | "timed out" | "error">> {
    const channels = [...this.activeChannels];
    this.activeChannels.clear();
    return Promise.all(channels.map((ch) => ch.unsubscribe()));
  }
}

/**
 * First-party, zero-dependency SupaCloud data-plane client factory
 * (Postrust REST/RPC + Zero-Fork FerrisKey OIDC Auth + Edge Functions + Storage + Realtime).
 */
export function createClient<
  TDatabase = GenericDatabase,
  TSchemaName extends string & keyof Omit<TDatabase, "__InternalSupabase"> = DefaultSchemaName<TDatabase>,
  TSchema extends GenericSchema = ResolveSchema<TDatabase, TSchemaName>,
>(
  projectUrl: string,
  publishableKey: string,
  options?: SupaCloudDataClientOptions<TSchemaName>,
): SupaCloudDataClient<TDatabase, TSchemaName, TSchema> {
  return new SupaCloudDataClient<TDatabase, TSchemaName, TSchema>(
    projectUrl,
    publishableKey,
    options,
  );
}
