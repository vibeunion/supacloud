/**
 * Pure runtime database surface for deployed applications and adapters.
 *
 * Intentionally excludes build-time/CLI governance, SQL AST parsing (`libpg-query`),
 * TypeScript compiler helpers, and filesystem code generators so runtime bundles
 * never pull non-portable build assets.
 */

export {
  createDatabaseAccessBoundary,
  DatabaseAccessError,
  type AuthenticatedDatabaseIdentity,
  type DatabaseAccessBoundary,
  type DatabaseAccessBoundaryOptions,
  type DatabaseAccessErrorCode,
} from './access.js';

export type {
  CallFunctionOptions,
  CallFunctionPolicy,
  CallFunctionVolatility,
  JsonArgument,
  ModelCommandStore,
  ModelCommandTransaction,
  ModelDatabase,
  ModelIdentityScope,
  ModelScalar,
  ReadFunctionArg,
  ReadFunctionRow,
} from './model-contract.js';

export {
  createRpcClient,
  defineRpcContract,
  RpcContractError,
  type RpcArgs,
  type RpcCallResult,
  type RpcContract,
  type RpcDecoder,
  type RpcResult,
  type RpcTransport,
} from './rpc.js';

export { isSafeDefinerSearchPath } from "./search-path";
export { COMMAND_RECEIPT_SQL, COMMAND_PERSISTENCE_SQL, COMMAND_PERSISTENCE_UPGRADE_SQL } from "./command-schema";
export {
  defineReadQuery,
  decodePostrustQuery,
  QueryBoundaryError,
  type QueryEvent,
  type QueryObserver,
  type ReadQueryDefinition,
} from "./query";
export {
  COMMAND_LEDGER_SQL,
  createPostgresCommandStore,
  type CommandDatabase,
  type CommandTransaction,
  type CommandSubmissionBinding,
} from "./command-adapter";
export {
  WORKFLOW_CHECKPOINT_SQL,
  createPostgresJobBatchStore,
  createPostgresWorkflowCheckpointStore,
  type PersistedJobBatchSnapshotLike,
  type PersistedWorkflowStateLike,
  type PgWorkflowQueryExecutor,
} from "./workflow-store";
