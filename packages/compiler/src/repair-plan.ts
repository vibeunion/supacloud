import type { Diagnostic, DiagnosticFix } from "./types";

export interface DiagnosticRepair {
  code: string;
  errorCode?: string;
  file?: string;
  line?: number;
  type: DiagnosticFix["type"];
  targetFile: string;
  fix: DiagnosticFix;
  readiness: "preview" | "input-required" | "manual";
  reason: string;
}

/**
 * Classifies suggestions without executing them or inferring policy.
 * Preview readiness does not guarantee that source preconditions still hold.
 */
export function createDiagnosticRepairPlan(diagnostics: readonly Diagnostic[]): DiagnosticRepair[] {
  return diagnostics.flatMap((diagnostic): DiagnosticRepair[] => {
    const fix = diagnostic.fix;
    if (!fix) return [];
    return [{
      code: diagnostic.code,
      ...(diagnostic.errorCode === undefined ? {} : { errorCode: diagnostic.errorCode }),
      ...(diagnostic.file === undefined ? {} : { file: diagnostic.file }),
      ...(diagnostic.line === undefined ? {} : { line: diagnostic.line }),
      type: fix.type,
      targetFile: fix.targetFile,
      fix,
      ...classifyFix(fix),
    }];
  });
}

function classifyFix(fix: DiagnosticFix): Pick<DiagnosticRepair, "readiness" | "reason"> {
  switch (fix.type) {
    case "set_command_mode":
      if (fix.value !== "required" && fix.value !== "none") {
        return { readiness: "input-required", reason: "Choose an explicit transaction or idempotency policy; no policy is inferred." };
      }
      break;
    case "add_command_permission":
      if (!fix.permission?.trim()) {
        return { readiness: "input-required", reason: "Choose an explicit business permission; privileges are never inferred." };
      }
      break;
    case "add_module_import":
      if (!fix.importPath || !fix.symbol) {
        return { readiness: "input-required", reason: "Supply the module import path and exported symbol before previewing." };
      }
      break;
    case "add_route_parameter_binding":
      break;
    case "remove_unused_command":
      break;
    case "remove_obsolete_skip_aspect":
      break;
    case "remove_aspect_policy":
      break;
    case "remove_fabric_weave_rule":
      break;
    case "remove_module_import":
      break;
    case "reorder_explicit_aspects":
      if (!fix.ownerClass?.trim() || !Array.isArray(fix.expectedOrder) || fix.expectedOrder.length === 0) {
        return { readiness: "input-required", reason: "Supply the target owner class and explicit aspect order before previewing." };
      }
      break;
    case "remove_explicit_aspect":
      if (!fix.ownerClass?.trim() || !fix.aspect?.trim()) {
        return { readiness: "input-required", reason: "Supply the target owner class and aspect identifier before previewing." };
      }
      break;
    case "allow_experimental_dependency":
      if (!fix.targetModule?.trim() || !fix.dependency?.trim()) {
        return { readiness: "input-required", reason: "Supply the target module name and experimental dependency identifier before previewing." };
      }
      break;
    case "replace_client_service_role_env":
      break;
    case "remove_escape_hatch_comment":
      break;
    case "narrow_client_select_columns":
      if (!fix.table?.trim() || !Array.isArray(fix.columns) || fix.columns.length === 0) {
        return { readiness: "input-required", reason: "Supply the target table and explicit safe column list before previewing." };
      }
      break;
    case "remove_diagnostic_suppression":
      if (!fix.code?.trim()) {
        return { readiness: "input-required", reason: "Supply the diagnostic code to remove from suppressDiagnostics." };
      }
      break;
    case "replace_legacy_aot_import":
      if (!fix.specifier?.trim()) {
        return { readiness: "input-required", reason: "Supply the legacy module specifier to replace." };
      }
      break;
    case "canonicalize_object_shape":
      if (!Array.isArray(fix.canonicalKeys) || fix.canonicalKeys.length < 2) {
        return { readiness: "input-required", reason: "Supply at least two canonical object keys to reorder." };
      }
      break;
    case "add_zmodel_composite_index":
      if (!fix.modelName?.trim() || !Array.isArray(fix.fields) || fix.fields.length === 0) {
        return { readiness: "input-required", reason: "Supply the target ZModel modelName and index field list before previewing." };
      }
      break;
    case "forward_abort_signal":
    case "convert_to_using":
    case "replace_syntax_pattern":
    case "replace_sync_io_call":
    case "add_abort_signal_parameter":
    case "redact_log_pii_field":
    case "preserve_error_cause":
    case "replace_insecure_random":
      break;
    default:
      return { readiness: "manual", reason: "The semantic fix executor does not implement this suggestion; edit and verify it manually." };
  }
  return { readiness: "preview", reason: "Preview with the semantic fix executor; source preconditions are checked before writing." };
}
