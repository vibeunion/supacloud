import {
  computeJobBackoffMs,
  createInMemoryModelDatabase,
  createJobSlicePort,
  createLiteDevHostWithFactory,
  createLiteModelBridge,
  createMembersSlicePort,
  createModelHostWithFactory,
  createModelSlicePort,
  createStaticModelDelegateMap,
  createTxCommandPort,
  startJobSliceWorkerLoop,
  verifyModelHostRole,
  type InMemoryModelDatabaseOptions,
  type JobSliceCommandConstructor,
  type JobSlicePort,
  type JobSlicePortOptions,
  type JobSliceProcessDueResult,
  type JobSliceRunRow,
  type JobSliceStatus,
  type JobSliceStoreTx,
  type JobWorkerLoopHandle,
  type LiteDevHostOptions,
  type LiteModelBridgeOptions,
  type MembersSliceCommandConstructor,
  type MembersSlicePort,
  type MembersSlicePortOptions,
  type MembersSliceRole,
  type MembersSliceRow,
  type MembersSliceStatus,
  type MembersSliceStoreTx,
  type ModelDelegateMapOptions,
  type ModelHostActor,
  type ModelHostApplicationBuildInput,
  type ModelHostContextBinding,
  type ModelHostDatabaseFacade,
  type ModelHostIdentityAuthority,
  type ModelHostOptions,
  type ModelHostPool,
  type ModelHostPrincipal,
  type ModelHostScopedDatabase,
  type ModelHostWorkerClaim,
  type ModelSliceCommandConstructor,
  type ModelSliceCommandInstance,
  type ModelSliceConfirmedReceipt,
  type ModelSlicePort,
  type ModelSlicePortOptions,
  type ModelSliceReadDelegate,
  type TxCommandSlicePort,
  type TxCommandSlicePortOptions,
} from "@supacloud/host";
import { createHttpTelemetry } from "./http-telemetry";
import { createApplication } from "./index";

export {
  computeJobBackoffMs,
  createInMemoryModelDatabase,
  createJobSlicePort,
  createLiteModelBridge,
  createMembersSlicePort,
  createModelSlicePort,
  createStaticModelDelegateMap,
  createTxCommandPort,
  startJobSliceWorkerLoop,
  verifyModelHostRole,
};

export type {
  InMemoryModelDatabaseOptions,
  JobSliceCommandConstructor,
  JobSlicePort,
  JobSlicePortOptions,
  JobSliceProcessDueResult,
  JobSliceRunRow,
  JobSliceStatus,
  JobSliceStoreTx,
  JobWorkerLoopHandle,
  LiteDevHostOptions,
  LiteModelBridgeOptions,
  MembersSliceCommandConstructor,
  MembersSlicePort,
  MembersSlicePortOptions,
  MembersSliceRole,
  MembersSliceRow,
  MembersSliceStatus,
  MembersSliceStoreTx,
  ModelDelegateMapOptions,
  ModelHostActor,
  ModelHostApplicationBuildInput,
  ModelHostContextBinding,
  ModelHostDatabaseFacade,
  ModelHostIdentityAuthority,
  ModelHostOptions,
  ModelHostPool,
  ModelHostPrincipal,
  ModelHostScopedDatabase,
  ModelHostWorkerClaim,
  ModelSliceCommandConstructor,
  ModelSliceCommandInstance,
  ModelSliceConfirmedReceipt,
  ModelSlicePort,
  ModelSlicePortOptions,
  ModelSliceReadDelegate,
  TxCommandSlicePort,
  TxCommandSlicePortOptions,
};

export async function createModelHost<
  TPrincipal extends ModelHostPrincipal = ModelHostPrincipal,
  TPorts = Record<string, unknown>,
  TWorkerInput = unknown,
  TWorkerResult = unknown,
>(options: ModelHostOptions<TPrincipal, TPorts, TWorkerInput, TWorkerResult>) {
  return createModelHostWithFactory(options, (input) => createApplication(input));
}

export function createLiteDevHost(options: LiteDevHostOptions) {
  return createLiteDevHostWithFactory(options, (input, telemetry) => {
    const app = createApplication(input);
    if (telemetry) {
      app.use(createHttpTelemetry(telemetry));
    }
    return app;
  });
}
