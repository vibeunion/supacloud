/**
 * Supabase ships separate ESM and CommonJS class declarations. Their protected
 * members are nominally distinct even when the runtime APIs are identical.
 * Preserve the caller's exact client type while accepting either declaration
 * graph. Type-only imports add no CommonJS runtime or duplicated state.
 */
import type { SupabaseClient as EsmSupabaseClient } from "@supabase/supabase-js" with { "resolution-mode": "import" };
import type { SupabaseClient as CommonJsSupabaseClient } from "@supabase/supabase-js"
  with { "resolution-mode": "require" };

export type SupabaseClient = EsmSupabaseClient | CommonJsSupabaseClient;

export type SupabaseRpcResult = { data: unknown; error: unknown; status: number };

/**
 * PostgREST request chains are deeply generic and the union above doubles every
 * instantiation. TypeScript 7.1 RC rejects those instantiations as excessively
 * deep (TS2589), so the SDK talks to REST through this structural contract.
 * Both declaration graphs satisfy it, and no caller-facing type is widened or
 * asserted: a `SupabaseClient` value is assignable to it as-is.
 */
export interface SupabaseRpcBuilder extends PromiseLike<SupabaseRpcResult> {
  retry(enabled?: boolean): SupabaseRpcBuilder;
  abortSignal(signal: AbortSignal): SupabaseRpcBuilder;
}

export interface SupabaseRpcClient {
  rpc(fn: string, args?: Record<string, unknown>): SupabaseRpcBuilder;
}

export interface SupabaseScopedRpcClient extends SupabaseRpcClient {
  schema(name: string): SupabaseRpcClient;
}
