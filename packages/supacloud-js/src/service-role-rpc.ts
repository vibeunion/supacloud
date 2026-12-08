import type { SupabaseClient, SupabaseRpcClient, SupabaseRpcResult } from "./supabase-types.js";

export async function invokeServiceRoleRpc<T>(
  supabase: SupabaseClient,
  functionName: string,
  request: object,
): Promise<T> {
  const rpcClient: SupabaseRpcClient = supabase;
  const rpcResult: SupabaseRpcResult = await rpcClient.rpc(
    functionName,
    { request },
  );
  const { data: rpcResponse, error: rpcError } = rpcResult;
  if (rpcError) throw rpcError;
  return rpcResponse as T;
}
