import type {
  SupaCloudDataClient,
  SupaCloudDataClientOptions,
} from "./data-client.js";
import type { FunctionInvokeOptions, FunctionsResponse } from "./functions-client.js";
import type { GenericDatabase, GenericSchema } from "./postrust-client.js";
import type { RealtimeChannelConfig } from "./realtime.js";

type DefaultSchemaName<TDatabase> = "public" extends string &
  keyof Omit<TDatabase, "__InternalSupabase">
  ? "public"
  : string & keyof Omit<TDatabase, "__InternalSupabase">;

type ResolveSchema<TDatabase, TSchemaName extends string> = TSchemaName extends keyof TDatabase
  ? TDatabase[TSchemaName] extends GenericSchema
    ? TDatabase[TSchemaName]
    : GenericSchema
  : GenericSchema;

export type SupabaseClient<
  TDatabase = GenericDatabase,
  TSchemaName extends string & keyof Omit<TDatabase, "__InternalSupabase"> = DefaultSchemaName<TDatabase>,
  TSchema extends GenericSchema = ResolveSchema<TDatabase, TSchemaName>,
> = SupaCloudDataClient<TDatabase, TSchemaName, TSchema>;

export type SupabaseClientOptions<TSchemaName extends string = "public"> =
  SupaCloudDataClientOptions<TSchemaName>;

export type SupabaseRpcResult = { data: unknown; error: unknown; status: number };

export interface SupabaseRpcBuilder extends PromiseLike<SupabaseRpcResult> {
  retry(enabled?: boolean): SupabaseRpcBuilder;
  abortSignal(signal: AbortSignal): SupabaseRpcBuilder;
}

export interface SupabaseRpcClient {
  rpc(fn: string, args?: Record<string, unknown>): SupabaseRpcBuilder;
}

export interface SupabaseScopedRpcClient {
  rpc?(fn: string, args?: Record<string, unknown>): SupabaseRpcBuilder;
  schema(name: string): SupabaseRpcClient;
}

export interface RealtimeChannelLike {
  on(
    type: "broadcast",
    filter: { event: string },
    callback: (payload: unknown) => void,
  ): RealtimeChannelLike;
  subscribe(
    callback?: (status: string, err?: Error) => void,
    timeout?: number,
  ): RealtimeChannelLike;
  unsubscribe?(): Promise<unknown>;
}

/**
 * Structural client contract satisfied by `SupaCloudDataClient<TDatabase>` (`createClient`)
 * as well as lightweight unit-test doubles.
 */
export interface SupabaseClientLike {
  readonly auth?: {
    getSession(): Promise<{
      data: { session: { access_token: string } | null };
      error: unknown;
    }>;
  };
  readonly functions?: {
    invoke<T = unknown>(
      functionName: string,
      options?: FunctionInvokeOptions,
    ): Promise<FunctionsResponse<T>>;
  };
  schema?(name: string): SupabaseRpcClient;
  rpc?(fn: string, args?: Record<string, unknown>): SupabaseRpcBuilder;
  channel?(
    name: string,
    opts?: RealtimeChannelConfig | { config?: RealtimeChannelConfig },
  ): RealtimeChannelLike;
  removeChannel?(channel: RealtimeChannelLike): Promise<unknown>;
}
