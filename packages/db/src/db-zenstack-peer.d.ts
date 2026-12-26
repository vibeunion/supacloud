// Build-time declaration bridge for the optional `@supacloud/db-zenstack` peer
// used by `databaseSources()` when compiling `.zmodel` inputs.
declare module "@supacloud/db-zenstack/model" {
  export function compileModel(...args: unknown[]): Promise<unknown>;
}
