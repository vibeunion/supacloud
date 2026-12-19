import { onDestroy } from "svelte";
import type { Readable } from "svelte/store";
import { createCommandScope, type CommandScope } from "@supacloud/contracts/client";

export {
  createDevPersonaStore,
  createOfficeTabularAdapter,
  createVibecodingI18nStore,
  createVibecodingRealtimeStore,
  resolveUiFormFields,
  resolveUiTableColumns,
  type CreateDevPersonaStoreOptions,
  type CreateVibecodingRealtimeStoreOptions,
  type DevPersonaStorageLike,
  type OfficeCsvExportOptions,
  type OfficeCsvImportResult,
  type ResolvedUiFormField,
  type ResolvedUiTableColumn,
  type VibecodingDevPersonaSpec,
  type VibecodingDevPersonaState,
  type VibecodingDevPersonaStore,
  type VibecodingI18nSnapshot,
  type VibecodingI18nStore,
  type VibecodingOfficeCellDataType,
  type VibecodingOfficeColumnSpec,
  type VibecodingOfficeSheetSpec,
  type VibecodingOfficeTabularAdapter,
  type VibecodingOfficeRowIssue,
  type VibecodingRealtimeEventPayload,
  type VibecodingRealtimeState,
  type VibecodingRealtimeStore,
  type VibecodingRealtimeTableBinding,
  type VibecodingUiCapabilities,
  type VibecodingUiEnumOption,
  type VibecodingUiFieldSpec,
  type VibecodingUiRelationLookup,
  type VibecodingUiResourceSpec,
} from "./vibecoding";

export {
  createBatchResourceAccessStore,
  createResourceAccessStore,
  describeAuthzDenial,
  formatAuthzDiagnosticTicket,
  parseAuthzDeniedPayload,
  type AccessRequestResult,
  type AccessRequestSubmission,
  type AccessRequestUiStatus,
  type AuthzDenialView,
  type BatchResourceAccessPayload,
  type BatchResourceAccessState,
  type BatchResourceAccessStatus,
  type BatchResourceAccessStore,
  type CreateBatchResourceAccessStoreOptions,
  type CreateResourceAccessStoreOptions,
  type PermissionBoundaryProps,
  type ResourceAccessState,
  type ResourceAccessStatus,
  type ResourceAccessStore,
  type SvelteAuthzDenyReason,
  type SvelteAuthzExplanation,
  type SvelteAuthzInheritedResourceRef,
  type SvelteAuthzLabelOptions,
  type SvelteAuthzLocale,
} from "./authz";

export {
  createProcedureQueryClient,
  createSvelteProcedureMutation,
  createSvelteProcedureQuery,
  getSharedProcedureQueryClient,
  resetSharedProcedureQueryClient,
  resolveProcedureDataState,
  useProcedureMutation,
  useProcedureQuery,
  type ProcedureDataStateInput,
  type ProcedureDataStateView,
  type ProcedureQueryRuntimeOptions,
  type ProcedureUiDataState,
  type ResolveProcedureDataStateOptions,
  type SvelteProcedureMutationConfig,
  type SvelteProcedureMutationState,
  type SvelteProcedureMutationStore,
  type SvelteProcedureQueryOptions,
  type SvelteProcedureQueryState,
  type SvelteProcedureQueryStore,
} from "./query";

/** Call during component initialization. Destruction cancels work, never persistent locks. */
export function createSvelteCommandScope(options: {
  /** Include tenant, actor and resource identity; toStore() adapts SvelteKit page state. */
  target?: Readable<string>;
  /** Bind beforeNavigate or another host router during component initialization. */
  onNavigate?(invalidate: () => void): void | (() => void);
} = {}): CommandScope {
  const scope = createCommandScope();
  let previous: string | undefined;
  let unsubscribe: (() => void) | undefined;
  let unbind: void | (() => void);
  onDestroy(() => {
    scope.destroy();
    unsubscribe?.();
    if (typeof unbind === "function") unbind();
  });
  try {
    unsubscribe = options.target?.subscribe((target) => {
      if (previous !== target) scope.invalidate();
      previous = target;
    });
    unbind = options.onNavigate?.(() => scope.invalidate());
  } catch (error) {
    scope.destroy();
    unsubscribe?.();
    throw error;
  }
  return scope;
}
