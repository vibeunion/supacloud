/// <reference path="./db-zenstack.d.ts" />
/** Compatibility re-export. The Bun SQL dialect lives with the ZenStack adapter. */
export {
  BUN_POSTGRES_DIALECT_CAPABILITIES,
  BunPostgresDialect,
  BunSqlCursorStreamingUnsupportedError,
  type BunPostgresDialectCapabilities,
  type BunSqlPool,
} from "@supacloud/db-zenstack";
