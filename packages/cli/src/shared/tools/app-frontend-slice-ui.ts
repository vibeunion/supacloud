import {
  type SliceUiFieldSpec,
  type SliceUiScaffoldInput,
  resolveSliceUiDisplayGroup,
} from "./app-frontend-templates";

function uiFieldTsType(field: SliceUiFieldSpec): string {
  if (field.enumOptions && field.enumOptions.length > 0) {
    return field.enumOptions.map((val) => JSON.stringify(val)).join(" | ");
  }
  if (!field.array && (field.typeName === "Int" || field.typeName === "Float")) {
    return "number";
  }
  if (!field.array && field.typeName === "Boolean") {
    return "boolean";
  }
  return "string";
}

function uiFieldDefaultExpr(field: SliceUiFieldSpec): string {
  if (field.enumOptions && field.enumOptions.length > 0) {
    return JSON.stringify(field.enumOptions[0] ?? "draft");
  }
  if (!field.array && (field.typeName === "Int" || field.typeName === "Float")) {
    return "0";
  }
  if (!field.array && field.typeName === "Boolean") {
    return "true";
  }
  if (!field.array && field.typeName === "Decimal") {
    return JSON.stringify("100.00");
  }
  if (!field.array && field.typeName === "BigInt") {
    return JSON.stringify("1");
  }
  if (!field.array && field.typeName === "Json") {
    return JSON.stringify("{}");
  }
  return '""';
}

function uiFieldSubmitExpr(field: SliceUiFieldSpec, formVar: string, idIsInt: boolean): string {
  if (field.name === "id") {
    return idIsInt ? "Date.now() % 1_000_000" : "crypto.randomUUID()";
  }
  const ref = `${formVar}.${field.name}`;
  if (field.array) {
    return `${ref}.split(",").map((part) => part.trim()).filter(Boolean)`;
  }
  if (field.typeName === "Json") {
    return `(() => { try { return JSON.parse(${ref} || "{}"); } catch { return {}; } })()`;
  }
  if (field.typeName === "DateTime") {
    return `(${ref} ? new Date(${ref}).toISOString() : new Date().toISOString())`;
  }
  if (field.typeName === "Int") {
    return `Math.trunc(Number(${ref}) || 0)`;
  }
  if (field.typeName === "Float") {
    return `Number(${ref}) || 0`;
  }
  if (field.typeName === "Boolean") {
    return `Boolean(${ref})`;
  }
  if (field.enumOptions && field.enumOptions.length > 0) {
    return ref;
  }
  return `${ref}.trim()`;
}

function uiFieldSubmitEntry(field: SliceUiFieldSpec, formVar: string, idIsInt: boolean): string {
  if (field.name === "id") {
    return `id: ${idIsInt ? "Date.now() % 1_000_000" : "crypto.randomUUID()"}`;
  }
  const key = JSON.stringify(field.name);
  const ref = `${formVar}.${field.name}`;
  if (
    field.optional
    && !field.array
    && field.typeName === "String"
    && !(field.enumOptions && field.enumOptions.length > 0)
  ) {
    return `${key}: ${ref}.trim() || null`;
  }
  if (field.optional && !field.array && field.typeName === "DateTime") {
    return `${key}: (${ref} ? new Date(${ref}).toISOString() : null)`;
  }
  return `${key}: ${uiFieldSubmitExpr(field, formVar, idIsInt)}`;
}


export function buildSliceUiFile(input: SliceUiScaffoldInput): { path: string; content: string } {
  const ext = input.framework === "react" ? "tsx" : input.framework;
  const path = `web/src/features/${input.slug}/${input.className}Panel.${ext}`;
  const hasList = input.ops.includes("list");
  const hasDetail = input.ops.includes("detail");
  const hasCreate = input.ops.includes("create");
  const hasUpdate = input.ops.includes("update");
  const hasDelete = input.ops.includes("delete");
  const hasApprove = input.ops.includes("approve");
  const modelSchema = input.modelSchema ?? "public";
  const modelTable = input.modelTable ?? input.slug;
  const storageBucket = input.storageBucket?.trim() || undefined;
  const outgoingRels = input.relations?.outgoing ?? [];
  const incomingRels = input.relations?.incoming ?? [];
  const outgoingByField = new Map(outgoingRels.map((rel) => [rel.fieldName, rel]));
  const needsSupabaseImport = Boolean(storageBucket || outgoingRels.length > 0 || incomingRels.length > 0);
  const relationTypeBlock = (outgoingRels.length > 0 || incomingRels.length > 0)
    ? `interface RelationOption {
  readonly id: string;
  readonly label: string;
}
function extractRelationOptions(rows: readonly unknown[], idCol: string, labelCol: string): RelationOption[] {
  const options: RelationOption[] = [];
  for (const row of rows) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) continue;
    const rawId = Reflect.get(row, idCol);
    if (typeof rawId !== "string" && typeof rawId !== "number") continue;
    const rawLabel = Reflect.get(row, labelCol) ?? rawId;
    options.push({ id: String(rawId), label: String(rawLabel) });
  }
  return options;
}\n`
    : "";

  const {
    formFields,
    firstLabelField,
    secondaryDisplayFields,
    allDetailFields,
  } = resolveSliceUiDisplayGroup(input);
  const editFields = (input.editableFields ?? formFields).filter((f) => f.name !== "id");
  const effectiveEditFields = editFields.length > 0 ? editFields : formFields;
  const tableSortColumns = [
    firstLabelField,
    ...secondaryDisplayFields.map((f) => f.name),
  ];
  const sortableFields = input.sortableFields && input.sortableFields.length > 0
    ? [...input.sortableFields]
    : [...new Set([firstLabelField, ...formFields.map((f) => f.name), "id"].filter(Boolean))];
  const defaultSortField = sortableFields.includes(firstLabelField)
    ? firstLabelField
    : (sortableFields[0] ?? "id");
  const sortOptionTags = sortableFields
    .map((fieldName) => `<option value=${JSON.stringify(fieldName)}>${fieldName}</option>`)
    .join("");
  const createInputExpr = input.createFields
    .map((f) => uiFieldSubmitEntry(f, "form", input.idIsInt))
    .join(", ");
  const editInputExpr = effectiveEditFields
    .map((f) => uiFieldSubmitEntry(f, "editForm", input.idIsInt))
    .join(", ");
  const formInterfaceFields = formFields
    .map((f) => `  ${f.name}: ${uiFieldTsType(f)};`)
    .join("\n");
  const formDefaultsExpr = formFields
    .map((f) => `${f.name}: ${uiFieldDefaultExpr(f)}`)
    .join(", ");
  const editInterfaceFields = effectiveEditFields
    .map((f) => `  ${f.name}: ${uiFieldTsType(f)};`)
    .join("\n");
  const editDefaultsExpr = effectiveEditFields
    .map((f) => `${f.name}: ${uiFieldDefaultExpr(f)}`)
    .join(", ");
  const uiFieldInitFromRowExpr = (f: SliceUiFieldSpec): string => {
    const rowRef = `row[${JSON.stringify(f.name)}]`;
    if (f.array) {
      return `Array.isArray(${rowRef}) ? (${rowRef} as unknown[]).join(", ") : String(${rowRef} ?? "")`;
    }
    if (f.typeName === "Boolean") {
      return `Boolean(${rowRef})`;
    }
    if (f.typeName === "Int" || f.typeName === "Float") {
      return `Number(${rowRef} ?? 0)`;
    }
    if (f.enumOptions && f.enumOptions.length > 0) {
      const optsList = f.enumOptions.map((o) => JSON.stringify(o)).join(", ");
      const fallback = JSON.stringify(f.enumOptions[0] ?? "draft");
      return `(() => { const raw = ${rowRef}; return ([${optsList}] as const).find((v) => v === raw) ?? ${fallback}; })()`;
    }
    if (f.typeName === "Json") {
      return `(() => { const raw = ${rowRef}; return typeof raw === "string" ? raw : JSON.stringify(raw ?? {}); })()`;
    }
    if (f.typeName === "DateTime") {
      return `(() => { const raw = String(${rowRef} ?? ""); return raw.length >= 16 && raw.includes("T") ? raw.slice(0, 16) : raw; })()`;
    }
    return `String(${rowRef} ?? "")`;
  };
  const editInitFromRowExpr = effectiveEditFields
    .map((f) => `${f.name}: ${uiFieldInitFromRowExpr(f)}`)
    .join(", ");
  const firstEditFieldSpec = effectiveEditFields.find((f) => f.name === firstLabelField);
  const needsEditFirstFieldTrimGuard = Boolean(
    firstEditFieldSpec
    && !firstEditFieldSpec.optional
    && !firstEditFieldSpec.array
    && firstEditFieldSpec.typeName === "String"
    && !(firstEditFieldSpec.enumOptions && firstEditFieldSpec.enumOptions.length > 0),
  );
  const editTestIdAttr = (f: SliceUiFieldSpec): string =>
    `data-testid=${JSON.stringify(f.name === firstLabelField ? "slice-edit-input" : `slice-edit-${f.name}`)}`;

  const approvePayload = input.hasVersion ? "{ body: { expectedVersion: row.version ?? 1 } }" : "{ body: {} }";
  const updateVersionExpr = input.hasVersion ? ", ...(row.version !== undefined ? { expectedVersion: row.version } : {})" : "";
  const rowType = `{ readonly id: string | number; readonly [key: string]: unknown; readonly state?: string; readonly status?: string; readonly version?: number }`;
  const toRuleExpr = (f: SliceUiFieldSpec): string =>
    `{ name: ${JSON.stringify(f.name)}, label: ${JSON.stringify(f.name)}, required: ${String(!f.optional && !f.array && f.typeName !== "Boolean" && !(f.enumOptions && f.enumOptions.length > 0))}, typeName: ${JSON.stringify(f.typeName)} }`;
  const createRulesLiteral = `[${formFields.map(toRuleExpr).join(", ")}]`;
  const editRulesLiteral = `[${effectiveEditFields.map(toRuleExpr).join(", ")}]`;
  const primitiveImports = [
    ...(hasList ? ["applyOptimisticRows"] : []),
    ...(hasDetail ? ["buildSliceHashRoute"] : []),
    "formatFieldValue",
    ...(hasDetail ? ["parseSliceHashRoute"] : []),
    "statusBadgeClass",
    "toggleRowSelection",
    "toggleSelectAllRows",
    ...(hasCreate || hasUpdate ? ["validateFormValues", "type FieldValidationRule"] : []),
  ].join(", ");

  const renderReactField = (f: SliceUiFieldSpec, mode: "create" | "edit" = "create"): string => {
    const stateVar = mode === "edit" ? "editForm" : "form";
    const setter = mode === "edit" ? "setEditForm" : "setForm";
    const editTid = mode === "edit" ? ` ${editTestIdAttr(f)}` : "";
    const ariaPrefix = mode === "edit" ? "edit-" : "";
    const rel = outgoingByField.get(f.name);
    if (rel) {
      const valueAssign = !f.array && (f.typeName === "Int" || f.typeName === "Float")
        ? "Number(e.target.value)"
        : "e.target.value";
      const selectTid = mode === "edit" ? `slice-edit-relation-${f.name}` : `relation-select-${f.name}`;
      const inputTid = mode === "edit" ? `slice-edit-${f.name}` : `field-${f.name}`;
      return `<div className="flex items-center gap-1"><select data-testid=${JSON.stringify(selectTid)} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}-select`)} value={String(${stateVar}.${f.name})} onChange={(e) => ${setter}((prev) => ({ ...prev, ${f.name}: ${valueAssign} }))} className="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-sm text-white"><option value="">Select ${rel.targetModel}...</option>{(relationOptions[${JSON.stringify(f.name)}] ?? []).map((opt) => <option key={opt.id} value={opt.id}>{opt.label}</option>)}</select><input value={${stateVar}.${f.name}} onChange={(e) => ${setter}((prev) => ({ ...prev, ${f.name}: ${valueAssign} }))} placeholder=${JSON.stringify(f.name)} data-testid=${JSON.stringify(inputTid)} className="w-32 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-sm text-white" /></div>`;
    }
    if (f.enumOptions && f.enumOptions.length > 0) {
      const opts = f.enumOptions.map((o) => `<option key=${JSON.stringify(o)} value=${JSON.stringify(o)}>${o}</option>`).join("");
      const fallback = JSON.stringify(f.enumOptions[0] ?? "draft");
      return `<select${editTid} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} value={${stateVar}.${f.name}} onChange={(e) => { const next = e.target.value; ${setter}((prev) => ({ ...prev, ${f.name}: ([${f.enumOptions.map((o) => JSON.stringify(o)).join(", ")}] as const).find((v) => v === next) ?? ${fallback} })); }} className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white">${opts}</select>`;
    }
    if (!f.array && f.typeName === "Boolean") {
      return `<label className="flex items-center gap-2 text-xs text-slate-300"><input${editTid} type="checkbox" checked={${stateVar}.${f.name}} onChange={(e) => ${setter}((prev) => ({ ...prev, ${f.name}: e.target.checked }))} /> ${f.name}</label>`;
    }
    if (!f.array && (f.typeName === "Int" || f.typeName === "Float")) {
      return `<input${editTid} type="number" step=${f.typeName === "Int" ? '"1"' : '"any"'} value={${stateVar}.${f.name}} onChange={(e) => ${setter}((prev) => ({ ...prev, ${f.name}: Number(e.target.value) }))} placeholder=${JSON.stringify(f.name)} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} className="w-28 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
    }
    if (!f.array && f.typeName === "DateTime") {
      return `<input${editTid} type="datetime-local" value={${stateVar}.${f.name}} onChange={(e) => ${setter}((prev) => ({ ...prev, ${f.name}: e.target.value }))} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
    }
    const req = mode === "create" && f.name === firstLabelField && !f.optional ? " required" : "";
    return `<input${req}${editTid} value={${stateVar}.${f.name}} onChange={(e) => ${setter}((prev) => ({ ...prev, ${f.name}: e.target.value }))} placeholder=${JSON.stringify(f.name)} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} className="min-w-28 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
  };

  const renderVueField = (f: SliceUiFieldSpec, mode: "create" | "edit" = "create"): string => {
    const stateVar = mode === "edit" ? "editForm" : "form";
    const editTid = mode === "edit" ? ` ${editTestIdAttr(f)}` : "";
    const ariaPrefix = mode === "edit" ? "edit-" : "";
    const rel = outgoingByField.get(f.name);
    if (rel) {
      const selectTid = mode === "edit" ? `slice-edit-relation-${f.name}` : `relation-select-${f.name}`;
      const inputTid = mode === "edit" ? `slice-edit-${f.name}` : `field-${f.name}`;
      return `<div class="flex items-center gap-1"><select data-testid=${JSON.stringify(selectTid)} v-model="${stateVar}.${f.name}" aria-label=${JSON.stringify(`${ariaPrefix}${f.name}-select`)} class="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-sm text-white"><option value="">Select ${rel.targetModel}...</option><option v-for="opt in (relationOptions['${f.name}'] ?? [])" :key="opt.id" :value="opt.id">{{ opt.label }}</option></select><input v-model="${stateVar}.${f.name}" placeholder=${JSON.stringify(f.name)} data-testid=${JSON.stringify(inputTid)} class="w-32 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-sm text-white" /></div>`;
    }
    if (f.enumOptions && f.enumOptions.length > 0) {
      const opts = f.enumOptions.map((o) => `<option value=${JSON.stringify(o)}>${o}</option>`).join("");
      return `<select${editTid} v-model="${stateVar}.${f.name}" aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} class="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white">${opts}</select>`;
    }
    if (!f.array && f.typeName === "Boolean") {
      return `<label class="flex items-center gap-2 text-xs text-slate-300"><input${editTid} type="checkbox" v-model="${stateVar}.${f.name}" /> ${f.name}</label>`;
    }
    if (!f.array && (f.typeName === "Int" || f.typeName === "Float")) {
      return `<input${editTid} type="number" v-model.number="${stateVar}.${f.name}" placeholder=${JSON.stringify(f.name)} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} class="w-28 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
    }
    if (!f.array && f.typeName === "DateTime") {
      return `<input${editTid} type="datetime-local" v-model="${stateVar}.${f.name}" aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} class="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
    }
    return `<input${editTid} v-model="${stateVar}.${f.name}" placeholder=${JSON.stringify(f.name)} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} class="min-w-28 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
  };

  const renderSvelteField = (f: SliceUiFieldSpec, mode: "create" | "edit" = "create"): string => {
    const stateVar = mode === "edit" ? "editForm" : "form";
    const editTid = mode === "edit" ? ` ${editTestIdAttr(f)}` : "";
    const ariaPrefix = mode === "edit" ? "edit-" : "";
    const rel = outgoingByField.get(f.name);
    if (rel) {
      const selectTid = mode === "edit" ? `slice-edit-relation-${f.name}` : `relation-select-${f.name}`;
      const inputTid = mode === "edit" ? `slice-edit-${f.name}` : `field-${f.name}`;
      return `<div class="flex items-center gap-1"><select data-testid=${JSON.stringify(selectTid)} bind:value={${stateVar}.${f.name}} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}-select`)} class="rounded-lg border border-slate-700 bg-slate-950 px-2 py-1.5 text-sm text-white"><option value="">Select ${rel.targetModel}...</option>{#each (relationOptions[${JSON.stringify(f.name)}] ?? []) as opt (opt.id)}<option value={opt.id}>{opt.label}</option>{/each}</select><input bind:value={${stateVar}.${f.name}} placeholder=${JSON.stringify(f.name)} data-testid=${JSON.stringify(inputTid)} class="w-32 rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-sm text-white" /></div>`;
    }
    if (f.enumOptions && f.enumOptions.length > 0) {
      const opts = f.enumOptions.map((o) => `<option value=${JSON.stringify(o)}>${o}</option>`).join("");
      return `<select${editTid} bind:value={${stateVar}.${f.name}} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} class="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white">${opts}</select>`;
    }
    if (!f.array && f.typeName === "Boolean") {
      return `<label class="flex items-center gap-2 text-xs text-slate-300"><input${editTid} type="checkbox" bind:checked={${stateVar}.${f.name}} /> ${f.name}</label>`;
    }
    if (!f.array && (f.typeName === "Int" || f.typeName === "Float")) {
      return `<input${editTid} type="number" bind:value={${stateVar}.${f.name}} placeholder=${JSON.stringify(f.name)} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} class="w-28 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
    }
    if (!f.array && f.typeName === "DateTime") {
      return `<input${editTid} type="datetime-local" bind:value={${stateVar}.${f.name}} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} class="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
    }
    return `<input${editTid} bind:value={${stateVar}.${f.name}} placeholder=${JSON.stringify(f.name)} aria-label=${JSON.stringify(`${ariaPrefix}${f.name}`)} class="min-w-28 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white" />`;
  };

  if (input.framework === "react") {
    return {
      path,
      content: `import { useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent } from "react";
import { createProcedureMutationController, createProcedureQuerySubscription, type ProcedureQuerySnapshot } from "@supacloud/query";
import { ${hasDetail ? "apiClient, " : ""}bindSliceRealtime, createUserApi, formatApiError, queryClient } from "../../lib/api";
import { ${primitiveImports} } from "../../lib/ui-primitives";
${needsSupabaseImport ? 'import { supabase } from "../../lib/supabase";\n' : ""}${relationTypeBlock}
interface CreateFormState {
${formInterfaceFields || "  title: string;"}
}

const INITIAL_FORM: CreateFormState = { ${formDefaultsExpr || 'title: ""'} };

interface EditFormState {
${editInterfaceFields || "  title: string;"}
}

const INITIAL_EDIT_FORM: EditFormState = { ${editDefaultsExpr || 'title: ""'} };
${hasCreate ? `const CREATE_VALIDATION_RULES: readonly FieldValidationRule[] = ${createRulesLiteral};` : ""}
${hasUpdate ? `const EDIT_VALIDATION_RULES: readonly FieldValidationRule[] = ${editRulesLiteral};` : ""}

export function ${input.className}Panel({ userKey }: { userKey: string }) {
  const api = useMemo(() => createUserApi(userKey), [userKey]);
  const [form, setForm] = useState<CreateFormState>(INITIAL_FORM);
  const [actionError, setActionError] = useState<string | null>(null);
  ${hasCreate ? "const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});" : ""}
  ${hasUpdate ? "const [editFieldErrors, setEditFieldErrors] = useState<Record<string, string>>({});" : ""}
  const [viewMode, setViewMode] = useState<"cards" | "table">("cards");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [optimisticUpdated, setOptimisticUpdated] = useState<Record<string, Partial<${rowType}>>>({});
  const [optimisticDeletedIds, setOptimisticDeletedIds] = useState<string[]>([]);
  ${hasList ? "const searchInputRef = useRef<HTMLInputElement | null>(null);" : ""}
  ${hasDelete ? `const [pendingDeleteRows, setPendingDeleteRows] = useState<${rowType}[]>([]);` : ""}
  ${hasUpdate ? "const [editingId, setEditingId] = useState<string | null>(null);\n  const [editForm, setEditForm] = useState<EditFormState>(INITIAL_EDIT_FORM);" : ""}
  ${storageBucket ? 'const [uploadedSignedUrl, setUploadedSignedUrl] = useState<string | null>(null);' : ""}
  ${outgoingRels.length > 0 ? 'const [relationOptions, setRelationOptions] = useState<Record<string, readonly RelationOption[]>>({});' : ""}
  ${incomingRels.length > 0 ? 'const [expandedRowId, setExpandedRowId] = useState<string | null>(null);\n  const [relatedRows, setRelatedRows] = useState<Record<string, readonly { readonly label: string }[]>>({});' : ""}
  ${hasDetail ? `const [detailRowId, setDetailRowId] = useState<string | null>(null);\n  const [detailRecord, setDetailRecord] = useState<${rowType} | null>(null);\n  const [detailLoading, setDetailLoading] = useState(false);` : ""}
  ${outgoingRels.length > 0 ? `useEffect(() => {
    let active = true;
    const loadRelations = async () => {
      const next: Record<string, readonly RelationOption[]> = {};
      ${outgoingRels.map((rel) => `{
        const res = await supabase.from(${JSON.stringify(rel.targetTable)}).select(${JSON.stringify(`${rel.targetColumn}, ${rel.labelField}`)});
        if (!res.error && Array.isArray(res.data)) {
          next[${JSON.stringify(rel.fieldName)}] = extractRelationOptions(res.data, ${JSON.stringify(rel.targetColumn)}, ${JSON.stringify(rel.labelField)});
        }
      }`).join("\n      ")}
      if (active) setRelationOptions(next);
    };
    void loadRelations();
    return () => { active = false; };
  }, [userKey]);` : ""}
  ${hasList ? `const [searchQuery, setSearchQuery] = useState("");
  const [sortBy, setSortBy] = useState<string>(${JSON.stringify(defaultSortField)});
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [pageOffset, setPageOffset] = useState(0);
  const PAGE_SIZE = 20;
  const [listState, setListState] = useState<ProcedureQuerySnapshot<unknown>>({
    data: undefined,
    error: null,
    status: "pending",
    isPending: true,
    isFetching: true,
    isError: false,
    isSuccess: false,
  });
  useEffect(() => {
    const rt = bindSliceRealtime({
      userKey,
      schema: ${JSON.stringify(modelSchema)},
      table: ${JSON.stringify(modelTable)},
      tags: [${JSON.stringify(`${input.slug}.list`)}, ${JSON.stringify(`${input.slug}.detail`)}],
    });
    return () => {
      void rt.unsubscribe();
    };
  }, [userKey]);
  useEffect(() => {
    const trimmed = searchQuery.trim();
    const listSub = createProcedureQuerySubscription(
      queryClient,
      api.${input.controllerKey}.query.queryOptions({
        query: {
          ...(trimmed ? { q: trimmed } : {}),
          sortBy,
          sortDir,
          limit: String(PAGE_SIZE),
          offset: String(pageOffset),
        },
      }),
    );
    const unsub = listSub.subscribe(setListState);
    return () => {
      unsub();
      listSub.destroy();
    };
  }, [api, searchQuery, sortBy, sortDir, pageOffset]);` : ""}
  ${hasCreate ? `const makeCreateCtrl = () => createProcedureMutationController(queryClient, api.${input.controllerKey}.create.mutationOptions({ queryClient }));
  const createCtrlRef = useRef<ReturnType<typeof makeCreateCtrl> | null>(null);
  useEffect(() => {
    const ctrl = makeCreateCtrl();
    createCtrlRef.current = ctrl;
    return () => {
      ctrl.destroy();
      if (createCtrlRef.current === ctrl) createCtrlRef.current = null;
    };
  }, [api]);` : ""}
  ${hasUpdate ? `const makeUpdateCtrl = () => createProcedureMutationController(queryClient, api.${input.controllerKey}.update.mutationOptions({ queryClient }));
  const updateCtrlRef = useRef<ReturnType<typeof makeUpdateCtrl> | null>(null);
  useEffect(() => {
    const ctrl = makeUpdateCtrl();
    updateCtrlRef.current = ctrl;
    return () => {
      ctrl.destroy();
      if (updateCtrlRef.current === ctrl) updateCtrlRef.current = null;
    };
  }, [api]);` : ""}
  ${hasDelete ? `const makeDeleteCtrl = () => createProcedureMutationController(queryClient, api.${input.controllerKey}.remove.mutationOptions({ queryClient }));
  const deleteCtrlRef = useRef<ReturnType<typeof makeDeleteCtrl> | null>(null);
  useEffect(() => {
    const ctrl = makeDeleteCtrl();
    deleteCtrlRef.current = ctrl;
    return () => {
      ctrl.destroy();
      if (deleteCtrlRef.current === ctrl) deleteCtrlRef.current = null;
    };
  }, [api]);` : ""}
  ${hasApprove ? `const makeApproveCtrl = () => createProcedureMutationController(queryClient, api.${input.controllerKey}.approve.mutationOptions({ queryClient }));
  const approveCtrlRef = useRef<ReturnType<typeof makeApproveCtrl> | null>(null);
  useEffect(() => {
    const ctrl = makeApproveCtrl();
    approveCtrlRef.current = ctrl;
    return () => {
      ctrl.destroy();
      if (approveCtrlRef.current === ctrl) approveCtrlRef.current = null;
    };
  }, [api]);` : ""}

  ${hasCreate ? `async function handleCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const ctrl = createCtrlRef.current;
    if (!ctrl) return;
    const errs = validateFormValues(form, CREATE_VALIDATION_RULES);
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      return;
    }
    setFieldErrors({});
    setActionError(null);
    try {
      await ctrl.mutateAsync({ input: { body: { ${createInputExpr} } }, execution: { idempotencyKey: crypto.randomUUID() } });
      setForm(INITIAL_FORM);
    } catch (err) {
      setActionError(formatApiError(err));
    }
  }` : ""}

  ${hasUpdate ? `function startEditing(row: ${rowType}) {
    setEditingId(String(row.id));
    setEditFieldErrors({});
    setEditForm({ ${editInitFromRowExpr} });
  }

  async function handleSaveUpdate(row: ${rowType}) {
    const ctrl = updateCtrlRef.current;
    if (!ctrl) return;
    const errs = validateFormValues(editForm, EDIT_VALIDATION_RULES);
    if (Object.keys(errs).length > 0) {
      setEditFieldErrors(errs);
      return;
    }
    ${needsEditFirstFieldTrimGuard ? `if (!String(editForm.${firstLabelField} ?? "").trim()) return;` : ""}
    const rowId = String(row.id);
    setEditFieldErrors({});
    setActionError(null);
    setOptimisticUpdated((prev) => ({ ...prev, [rowId]: { ...editForm } as Partial<${rowType}> }));
    try {
      await ctrl.mutateAsync({
        input: { params: { id: rowId }, body: { ${editInputExpr}${updateVersionExpr} } },
        execution: { idempotencyKey: crypto.randomUUID() },
      });
      setEditingId(null);
      setEditForm(INITIAL_EDIT_FORM);
    } catch (err) {
      setActionError(formatApiError(err));
    } finally {
      setOptimisticUpdated((prev) => {
        const next = { ...prev };
        delete next[rowId];
        return next;
      });
    }
  }` : ""}

  ${hasDelete ? `async function executeDeleteRows(targets: readonly ${rowType}[]) {
    const ctrl = deleteCtrlRef.current;
    if (!ctrl || targets.length === 0) return;
    setActionError(null);
    const targetIds = targets.map((r) => String(r.id));
    setPendingDeleteRows([]);
    setOptimisticDeletedIds((prev) => [...new Set([...prev, ...targetIds])]);
    const removedIds: string[] = [];
    try {
      for (const row of targets) {
        await ctrl.mutateAsync({
          input: { params: { id: String(row.id) } },
          execution: { idempotencyKey: crypto.randomUUID() },
        });
        removedIds.push(String(row.id));
      }
      setSelectedIds((prev) => prev.filter((id) => !removedIds.includes(id)));
    } catch (err) {
      setOptimisticDeletedIds((prev) => prev.filter((id) => !targetIds.includes(id)));
      setActionError(formatApiError(err));
    } finally {
      setOptimisticDeletedIds((prev) => prev.filter((id) => !removedIds.includes(id)));
    }
  }` : ""}

  ${hasApprove ? `async function handleApprove(row: ${rowType}) {
    const ctrl = approveCtrlRef.current;
    if (!ctrl) return;
    const rowId = String(row.id);
    setActionError(null);
    setOptimisticUpdated((prev) => ({ ...prev, [rowId]: { state: "approved", status: "approved" } }));
    try {
      await ctrl.mutateAsync({
        input: { params: { id: rowId }, ...(${approvePayload}) },
        execution: { idempotencyKey: crypto.randomUUID() },
      });
    } catch (err) {
      setActionError(formatApiError(err));
    } finally {
      setOptimisticUpdated((prev) => {
        const next = { ...prev };
        delete next[rowId];
        return next;
      });
    }
  }

  async function handleBulkApprove() {
    const targets = rows.filter((r) => selectedIds.includes(String(r.id)));
    for (const row of targets) {
      await handleApprove(row);
    }
    setSelectedIds([]);
  }` : ""}

  ${hasDetail ? `async function openDetailById(key: string, fallbackRow?: ${rowType}) {
    setDetailRowId(key);
    setDetailLoading(true);
    try {
      const fetched = await apiClient.${input.controllerKey}.detail({ params: { id: key } });
      setDetailRecord((fetched && typeof fetched === "object" ? (fetched as ${rowType}) : null) ?? fallbackRow ?? null);
    } catch {
      setDetailRecord(fallbackRow ?? null);
    } finally {
      setDetailLoading(false);
    }
  }

  async function handleToggleDetail(row: ${rowType}) {
    const key = String(row.id);
    if (detailRowId === key) {
      setDetailRowId(null);
      setDetailRecord(null);
      window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)});
      return;
    }
    window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)}, key);
    await openDetailById(key, row);
  }

  useEffect(() => {
    const syncDetailFromHash = () => {
      const route = parseSliceHashRoute(window.location.hash, "");
      if (route.slug === ${JSON.stringify(input.slug)} && route.detailId) {
        if (detailRowId !== route.detailId) {
          void openDetailById(route.detailId);
        }
      } else if (detailRowId !== null) {
        setDetailRowId(null);
        setDetailRecord(null);
      }
    };
    syncDetailFromHash();
    window.addEventListener("hashchange", syncDetailFromHash);
    return () => window.removeEventListener("hashchange", syncDetailFromHash);
  }, [detailRowId]);` : ""}

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        ${hasDelete ? `if (pendingDeleteRows.length > 0) { setPendingDeleteRows([]); return; }` : ""}
        ${hasDetail ? `if (detailRowId !== null) { setDetailRowId(null); setDetailRecord(null); window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)}); return; }` : ""}
        ${hasUpdate ? `if (editingId !== null) { setEditingId(null); return; }` : ""}
      }
      if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const tag = (document.activeElement as { tagName?: string } | null)?.tagName ?? "";
        if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
          ${hasList ? `event.preventDefault();\n          searchInputRef.current?.focus();` : ""}
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  });

  ${incomingRels.length > 0 ? `async function handleToggleRelated(row: ${rowType}) {
    const key = String(row.id);
    if (expandedRowId === key) {
      setExpandedRowId(null);
      return;
    }
    setExpandedRowId(key);
    const loaded: { readonly label: string }[] = [];
    ${incomingRels.map((rel) => `{
      const res = await supabase.from(${JSON.stringify(rel.childTable)}).select("*").eq(${JSON.stringify(rel.fkColumn)}, row.id);
      if (!res.error && Array.isArray(res.data)) {
        for (const item of extractRelationOptions(res.data, "id", ${JSON.stringify(rel.labelField)})) {
          loaded.push({ label: \`${rel.childModel}: \${item.label}\` });
        }
      }
    }`).join("\n    ")}
    setRelatedRows((prev) => ({ ...prev, [key]: loaded }));
  }` : ""}

  ${storageBucket ? `async function handleFileUpload(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setActionError(null);
    const { data: sessData } = await supabase.auth.getSession();
    const tenantFolder = String(sessData.session?.user.app_metadata?.["tenant_id"] ?? userKey);
    const objectPath = \`\${tenantFolder}/\${crypto.randomUUID()}-\${file.name}\`;
    const up = await supabase.storage.from(${JSON.stringify(storageBucket)}).upload(objectPath, file);
    if (up.error) {
      setActionError(up.error.message);
      return;
    }
    const signed = await supabase.storage.from(${JSON.stringify(storageBucket)}).createSignedUrl(objectPath, 3600);
    if (signed.error) {
      setActionError(signed.error.message);
      return;
    }
    setUploadedSignedUrl(signed.data.signedUrl);
  }` : ""}

  ${hasList ? `const serverRows = Array.isArray(listState.data) ? (listState.data as ${rowType}[]) : [];
  const rows = applyOptimisticRows(serverRows, { updated: optimisticUpdated, deletedIds: optimisticDeletedIds });
  const isInitialLoading = listState.isPending && serverRows.length === 0;
  function handleColumnSort(col: string) {
    if (sortBy === col) {
      setSortDir((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(col);
      setSortDir("asc");
    }
    setPageOffset(0);
  }` : `const rows: ${rowType}[] = (void optimisticUpdated, void optimisticDeletedIds, []);
  const isInitialLoading = false;`}
  const visibleIds = rows.map((r) => String(r.id));
  const allSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.includes(id));

  return (
    <div data-testid="slice-panel" className="rounded-xl border border-slate-800 bg-[var(--sc-surface,#0f172a)] p-4 space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <h3 className="text-sm font-semibold text-white">${input.className}</h3>
          <div className="inline-flex rounded-lg border border-slate-800 bg-slate-950 p-0.5 text-xs">
            <button
              data-testid="slice-view-list"
              type="button"
              onClick={() => setViewMode("cards")}
              className={viewMode === "cards" ? "rounded bg-slate-800 px-2 py-0.5 text-white" : "px-2 py-0.5 text-slate-400"}
            >
              Cards
            </button>
            <button
              data-testid="slice-view-table"
              type="button"
              onClick={() => setViewMode("table")}
              className={viewMode === "table" ? "rounded bg-slate-800 px-2 py-0.5 text-white" : "px-2 py-0.5 text-slate-400"}
            >
              Table
            </button>
          </div>
        </div>
        ${storageBucket ? `<label className="cursor-pointer rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800">
          Upload to ${storageBucket}
          <input data-testid="slice-upload-input" type="file" className="hidden" onChange={(e) => void handleFileUpload(e)} />
        </label>` : ""}
      </div>
      ${storageBucket ? `{uploadedSignedUrl && <div data-testid="slice-signed-url" className="text-xs text-emerald-300 truncate">Signed URL: <a href={uploadedSignedUrl} target="_blank" rel="noreferrer" className="underline">{uploadedSignedUrl}</a></div>}` : ""}
      ${hasCreate ? `<form noValidate data-testid="slice-create-form" onSubmit={(e) => void handleCreate(e)} className="flex flex-wrap items-center gap-2">
        ${formFields.map((f) => renderReactField(f, "create")).join("\n        ")}
        <button data-testid="slice-create-submit" type="submit" className="rounded-lg bg-emerald-500 px-3 py-1.5 text-sm font-medium text-slate-950">Create</button>
      </form>
      {Object.keys(fieldErrors).length > 0 && (
        <div className="flex flex-wrap gap-2 text-xs text-rose-300">
          {Object.entries(fieldErrors).map(([field, msg]) => (
            <span key={field} data-testid={\`slice-field-error-\${field}\`} role="alert">{msg}</span>
          ))}
        </div>
      )}` : ""}
      {actionError && <div data-testid="slice-error" className="rounded border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">{actionError}</div>}
      ${hasList ? `<div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-xs text-slate-400">
          <input
            data-testid="slice-select-all"
            type="checkbox"
            checked={allSelected}
            onChange={() => setSelectedIds((prev) => toggleSelectAllRows(prev, visibleIds))}
          />
          All
        </label>
        <input
          ref={searchInputRef}
          data-testid="slice-search-input"
          type="search"
          value={searchQuery}
          onChange={(e) => { setSearchQuery(e.target.value); setPageOffset(0); }}
          placeholder=${JSON.stringify(`Search ${input.className}...`)}
          aria-label="search"
          className="min-w-36 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white"
        />
        <select
          data-testid="slice-sort-by"
          value={sortBy}
          onChange={(e) => { setSortBy(e.target.value); setPageOffset(0); }}
          aria-label="sort-by"
          className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
        >
          ${sortOptionTags}
        </select>
        <select
          data-testid="slice-sort-dir"
          value={sortDir}
          onChange={(e) => { setSortDir(e.target.value === "desc" ? "desc" : "asc"); setPageOffset(0); }}
          aria-label="sort-dir"
          className="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
        >
          <option value="asc">asc</option>
          <option value="desc">desc</option>
        </select>
      </div>` : ""}
      {selectedIds.length > 0 && (
        <div data-testid="slice-bulk-bar" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-950/20 px-3 py-2 text-xs text-slate-200">
          <span>{selectedIds.length} selected</span>
          <div className="flex items-center gap-2">
            ${hasApprove ? `<button data-testid="slice-bulk-approve-btn" type="button" onClick={() => void handleBulkApprove()} className="rounded border border-emerald-500/40 px-2.5 py-1 text-emerald-300">Approve Selected</button>` : ""}
            ${hasDelete ? `<button data-testid="slice-bulk-delete-btn" type="button" onClick={() => setPendingDeleteRows(rows.filter((r) => selectedIds.includes(String(r.id))))} className="rounded border border-rose-500/40 px-2.5 py-1 text-rose-300">Delete Selected</button>` : ""}
            <button type="button" onClick={() => setSelectedIds([])} className="rounded border border-slate-700 px-2 py-1 text-slate-300">Clear</button>
          </div>
        </div>
      )}
      {rows.length === 0 && !isInitialLoading ? (
        <div data-testid="slice-empty-state" className="rounded-lg border border-dashed border-slate-800 px-4 py-6 text-center text-xs text-slate-400">
          No ${input.className} records yet. Create your first item above.
        </div>
      ) : viewMode === "table" ? (
        <div className="overflow-x-auto rounded-lg border border-slate-800">
          <table data-testid="slice-table" className="w-full text-left text-xs text-slate-200">
            <thead className="bg-slate-950 text-slate-400">
              <tr>
                <th className="w-8 px-3 py-2"></th>
                ${tableSortColumns.map((col) => `<th className="px-3 py-2">
                  <button data-testid=${JSON.stringify(`slice-col-sort-${col}`)} type="button" ${hasList ? `onClick={() => handleColumnSort(${JSON.stringify(col)})}` : ""} className="font-medium hover:text-white">${col}</button>
                </th>`).join("\n                ")}
                <th className="px-3 py-2">status</th>
                <th className="px-3 py-2 text-right">actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800 bg-slate-950/60">
              {rows.map((row) => (
                <tr key={String(row.id)} data-testid="slice-table-row">
                  <td className="px-3 py-2">
                    <input
                      data-testid="slice-select-row"
                      type="checkbox"
                      checked={selectedIds.includes(String(row.id))}
                      onChange={() => setSelectedIds((prev) => toggleRowSelection(prev, String(row.id)))}
                    />
                  </td>
                  <td className="px-3 py-2 font-medium text-white">{String(row[${JSON.stringify(firstLabelField)}] ?? row.id)}</td>
                  ${secondaryDisplayFields.map((f) => `<td className="px-3 py-2 text-slate-300">{formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)})}</td>`).join("\n                  ")}
                  <td className="px-3 py-2">
                    {Boolean(row.state ?? row.status) && (
                      <span data-testid="slice-row-status" className={statusBadgeClass(row.state ?? row.status)}>{String(row.state ?? row.status ?? "")}</span>
                    )}
                  </td>
                  <td className="px-3 py-2 text-right space-x-1">
                    ${hasDetail ? `<button data-testid="slice-detail-btn" type="button" onClick={() => void handleToggleDetail(row)} className="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300">{detailRowId === String(row.id) ? "Hide" : "Details"}</button>` : ""}
                    ${hasUpdate ? `<button data-testid="slice-edit-btn" type="button" onClick={() => { setViewMode("cards"); startEditing(row); }} className="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-200">Edit</button>` : ""}
                    ${hasApprove ? `<button data-testid="slice-approve-btn" type="button" onClick={() => void handleApprove(row)} className="rounded border border-emerald-500/40 px-2 py-0.5 text-xs text-emerald-300">Approve</button>` : ""}
                    ${hasDelete ? `<button data-testid="slice-delete-btn" type="button" onClick={() => setPendingDeleteRows([row])} className="rounded border border-rose-500/40 px-2 py-0.5 text-xs text-rose-300">Delete</button>` : ""}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <ul className="space-y-2">
          {rows.map((row) => (
            <li key={String(row.id)} data-testid="slice-row" className="flex flex-col gap-2 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-start gap-2.5 flex-1">
                  <input
                    data-testid="slice-select-row"
                    type="checkbox"
                    checked={selectedIds.includes(String(row.id))}
                    onChange={() => setSelectedIds((prev) => toggleRowSelection(prev, String(row.id)))}
                    className="mt-1"
                  />
                  ${hasUpdate ? `{editingId === String(row.id) ? (
                    <div data-testid="slice-edit-form" className="flex flex-wrap flex-1 items-center gap-2">
                      ${effectiveEditFields.map((f) => renderReactField(f, "edit")).join("\n                      ")}
                      <button data-testid="slice-save-btn" type="button" onClick={() => void handleSaveUpdate(row)} className="rounded border border-emerald-500/40 px-2 py-1 text-xs text-emerald-300">Save</button>
                      <button type="button" onClick={() => { setEditingId(null); setEditFieldErrors({}); }} className="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">Cancel</button>
                      {Object.entries(editFieldErrors).map(([field, msg]) => (
                        <span key={field} data-testid={\`slice-edit-error-\${field}\`} role="alert" className="text-xs text-rose-300">{msg}</span>
                      ))}
                    </div>
                  ) : (
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium text-white">{String(row[${JSON.stringify(firstLabelField)}] ?? row.id)}</span>
                        {Boolean(row.state ?? row.status) && (
                          <span data-testid="slice-row-status" className={statusBadgeClass(row.state ?? row.status)}>{String(row.state ?? row.status ?? "")}</span>
                        )}
                      </div>
                      ${secondaryDisplayFields.length > 0 ? `<div data-testid="slice-row-meta" className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-400">
                        ${secondaryDisplayFields.map((f) => `<span>${f.name}: <strong className="text-slate-200">{formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)})}</strong></span>`).join("\n                        ")}
                      </div>` : ""}
                    </div>
                  )}` : `<div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-white">{String(row[${JSON.stringify(firstLabelField)}] ?? row.id)}</span>
                      {Boolean(row.state ?? row.status) && (
                        <span data-testid="slice-row-status" className={statusBadgeClass(row.state ?? row.status)}>{String(row.state ?? row.status ?? "")}</span>
                      )}
                    </div>
                    ${secondaryDisplayFields.length > 0 ? `<div data-testid="slice-row-meta" className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-400">
                      ${secondaryDisplayFields.map((f) => `<span>${f.name}: <strong className="text-slate-200">{formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)})}</strong></span>`).join("\n                      ")}
                    </div>` : ""}
                  </div>`}
                </div>
                <div className="flex items-center gap-1.5">
                  ${hasDetail ? `<button data-testid="slice-detail-btn" type="button" onClick={() => void handleToggleDetail(row)} className="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">{detailRowId === String(row.id) ? "Hide" : "Details"}</button>` : ""}
                  ${incomingRels.length > 0 ? `<button data-testid="slice-related-btn" type="button" onClick={() => void handleToggleRelated(row)} className="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">Related</button>` : ""}
                  ${hasUpdate ? `<button data-testid="slice-edit-btn" type="button" onClick={() => startEditing(row)} className="rounded border border-slate-700 px-2 py-1 text-xs text-slate-200">Edit</button>` : ""}
                  ${hasApprove ? `<button data-testid="slice-approve-btn" type="button" onClick={() => void handleApprove(row)} className="rounded border border-emerald-500/40 px-2.5 py-1 text-xs text-emerald-300">Approve</button>` : ""}
                  ${hasDelete ? `<button data-testid="slice-delete-btn" type="button" onClick={() => setPendingDeleteRows([row])} className="rounded border border-rose-500/40 px-2 py-1 text-xs text-rose-300">Delete</button>` : ""}
                </div>
              </div>
              ${hasDetail ? `{detailRowId === String(row.id) && (
                <div data-testid="slice-detail-drawer" className="rounded border border-slate-800 bg-slate-900/80 px-3 py-2 text-xs text-slate-300 space-y-2">
                  {detailLoading ? (
                    <div>Loading details...</div>
                  ) : (
                    <dl className="grid grid-cols-2 gap-x-4 gap-y-1">
                      ${allDetailFields.map((f) => `<div className="flex items-center justify-between gap-2"><dt className="text-slate-400">${f.name}</dt><dd className="text-slate-100">{formatFieldValue((detailRecord ?? row)[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)})}</dd></div>`).join("\n                      ")}
                    </dl>
                  )}
                </div>
              )}` : ""}
              ${incomingRels.length > 0 ? `{expandedRowId === String(row.id) && (
                <div data-testid="slice-related-list" className="rounded border border-slate-800 bg-slate-900/70 px-2.5 py-1.5 text-xs text-slate-300 space-y-1">
                  {(relatedRows[String(row.id)] ?? []).length === 0 ? <div>No related items.</div> : (relatedRows[String(row.id)] ?? []).map((item, idx) => <div key={idx}>{item.label}</div>)}
                </div>
              )}` : ""}
            </li>
          ))}
        </ul>
      )}
      ${hasDelete ? `{pendingDeleteRows.length > 0 && (
        <div role="dialog" aria-modal="true" data-testid="slice-confirm-dialog" className="rounded-lg border border-rose-500/40 bg-slate-950 p-3 text-xs text-slate-200 flex flex-wrap items-center justify-between gap-2">
          <span>Confirm deletion of {pendingDeleteRows.length} ${input.className} record(s)?</span>
          <div className="flex items-center gap-2">
            <button data-testid="slice-confirm-cancel" type="button" onClick={() => setPendingDeleteRows([])} className="rounded border border-slate-700 px-2.5 py-1 text-slate-300">Cancel</button>
            <button data-testid="slice-confirm-ok" type="button" onClick={() => void executeDeleteRows(pendingDeleteRows)} className="rounded bg-rose-500 px-2.5 py-1 font-medium text-white">Confirm Delete</button>
          </div>
        </div>
      )}` : ""}
      ${hasList ? `<div className="flex items-center justify-between text-xs text-slate-400">
        <button data-testid="slice-page-prev" type="button" disabled={pageOffset === 0} onClick={() => setPageOffset((prev) => Math.max(0, prev - PAGE_SIZE))} className="rounded border border-slate-700 px-2 py-1 text-slate-200 disabled:opacity-40">Prev</button>
        <span data-testid="slice-page-indicator">Page {Math.floor(pageOffset / PAGE_SIZE) + 1}</span>
        <button data-testid="slice-page-next" type="button" disabled={rows.length < PAGE_SIZE} onClick={() => setPageOffset((prev) => prev + PAGE_SIZE)} className="rounded border border-slate-700 px-2 py-1 text-slate-200 disabled:opacity-40">Next</button>
      </div>` : ""}
    </div>
  );
}
`,
    };
  }

  if (input.framework === "vue") {
    return {
      path,
      content: `<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import { createProcedureMutationController, createProcedureQuerySubscription, type ProcedureQuerySnapshot } from "@supacloud/query";
import { ${hasDetail ? "apiClient, " : ""}bindSliceRealtime, createUserApi, formatApiError, queryClient } from "../../lib/api";
import { ${primitiveImports} } from "../../lib/ui-primitives";
${needsSupabaseImport ? 'import { supabase } from "../../lib/supabase";\n' : ""}${relationTypeBlock}
interface CreateFormState {
${formInterfaceFields || "  title: string;"}
}

interface EditFormState {
${editInterfaceFields || "  title: string;"}
}

type RowItem = ${rowType};
${hasCreate ? `const CREATE_VALIDATION_RULES: readonly FieldValidationRule[] = ${createRulesLiteral};` : ""}
${hasUpdate ? `const EDIT_VALIDATION_RULES: readonly FieldValidationRule[] = ${editRulesLiteral};` : ""}
const props = defineProps<{ userKey: string }>();
const api = createUserApi(props.userKey);
const form = reactive<CreateFormState>({ ${formDefaultsExpr || 'title: ""'} });
const actionError = ref<string | null>(null);
${hasCreate ? "const fieldErrors = ref<Record<string, string>>({});" : ""}
${hasUpdate ? "const editFieldErrors = ref<Record<string, string>>({});" : ""}
const viewMode = ref<"cards" | "table">("cards");
const selectedIds = ref<string[]>([]);
const optimisticUpdated = ref<Record<string, Partial<RowItem>>>({});
const optimisticDeletedIds = ref<string[]>([]);
${hasList ? "const searchInputRef = ref<HTMLInputElement | null>(null);" : ""}
${hasDelete ? `const pendingDeleteRows = ref<RowItem[]>([]);` : ""}
${hasUpdate ? `const editingId = ref<string | null>(null);\nconst editForm = reactive<EditFormState>({ ${editDefaultsExpr || 'title: ""'} });` : ""}
${storageBucket ? 'const uploadedSignedUrl = ref<string | null>(null);' : ""}
${outgoingRels.length > 0 ? 'const relationOptions = ref<Record<string, readonly RelationOption[]>>({});' : ""}
${incomingRels.length > 0 ? 'const expandedRowId = ref<string | null>(null);\nconst relatedRows = ref<Record<string, readonly { readonly label: string }[]>>({});' : ""}
${hasDetail ? `const detailRowId = ref<string | null>(null);\nconst detailRecord = ref<RowItem | null>(null);\nconst detailLoading = ref(false);` : ""}
${outgoingRels.length > 0 ? `onMounted(async () => {
  const next: Record<string, readonly RelationOption[]> = {};
  ${outgoingRels.map((rel) => `{
    const res = await supabase.from(${JSON.stringify(rel.targetTable)}).select(${JSON.stringify(`${rel.targetColumn}, ${rel.labelField}`)});
    if (!res.error && Array.isArray(res.data)) {
      next[${JSON.stringify(rel.fieldName)}] = extractRelationOptions(res.data, ${JSON.stringify(rel.targetColumn)}, ${JSON.stringify(rel.labelField)});
    }
  }`).join("\n  ")}
  relationOptions.value = next;
});` : ""}
${hasList ? `const searchQuery = ref("");
const sortBy = ref<string>(${JSON.stringify(defaultSortField)});
const sortDir = ref<"asc" | "desc">("asc");
const pageOffset = ref(0);
const PAGE_SIZE = 20;
function buildListOptions() {
  const trimmed = searchQuery.value.trim();
  return api.${input.controllerKey}.query.queryOptions({
    query: {
      ...(trimmed ? { q: trimmed } : {}),
      sortBy: sortBy.value,
      sortDir: sortDir.value,
      limit: String(PAGE_SIZE),
      offset: String(pageOffset.value),
    },
  });
}
let listSub = createProcedureQuerySubscription(queryClient, buildListOptions());
const listState = ref(listSub.getSnapshot());
let unsubList = listSub.subscribe((snap) => { listState.value = snap; });
watch([searchQuery, sortBy, sortDir, pageOffset], () => {
  unsubList();
  listSub.destroy();
  listSub = createProcedureQuerySubscription(queryClient, buildListOptions());
  listState.value = listSub.getSnapshot();
  unsubList = listSub.subscribe((snap) => { listState.value = snap; });
});
const rt = bindSliceRealtime({
  userKey: props.userKey,
  schema: ${JSON.stringify(modelSchema)},
  table: ${JSON.stringify(modelTable)},
  tags: [${JSON.stringify(`${input.slug}.list`)}, ${JSON.stringify(`${input.slug}.detail`)}],
});` : ""}
${hasCreate ? `const createCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.create.mutationOptions({ queryClient }));` : ""}
${hasUpdate ? `const updateCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.update.mutationOptions({ queryClient }));` : ""}
${hasDelete ? `const deleteCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.remove.mutationOptions({ queryClient }));` : ""}
${hasApprove ? `const approveCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.approve.mutationOptions({ queryClient }));` : ""}

onUnmounted(() => {
  ${hasList ? "unsubList();\n  listSub.destroy();\n  void rt.unsubscribe();" : ""}
  ${hasCreate ? "createCtrl.destroy();" : ""}
  ${hasUpdate ? "updateCtrl.destroy();" : ""}
  ${hasDelete ? "deleteCtrl.destroy();" : ""}
  ${hasApprove ? "approveCtrl.destroy();" : ""}
});

const rows = computed<RowItem[]>(() => {
  ${hasList ? `const serverRows = Array.isArray(listState.value.data) ? (listState.value.data as RowItem[]) : [];
  return applyOptimisticRows(serverRows, { updated: optimisticUpdated.value, deletedIds: optimisticDeletedIds.value });` : "void optimisticUpdated.value;\n  void optimisticDeletedIds.value;\n  return [];"}
});
const isInitialLoading = computed(() => ${hasList ? "listState.value.isPending && (!Array.isArray(listState.value.data) || listState.value.data.length === 0)" : "false"});
const visibleIds = computed(() => rows.value.map((r) => String(r.id)));
const allSelected = computed(() => visibleIds.value.length > 0 && visibleIds.value.every((id) => selectedIds.value.includes(id)));

${hasList ? `function handleColumnSort(col: string) {
  if (sortBy.value === col) {
    sortDir.value = sortDir.value === "asc" ? "desc" : "asc";
  } else {
    sortBy.value = col;
    sortDir.value = "asc";
  }
  pageOffset.value = 0;
}` : ""}

${hasCreate ? `async function handleCreate() {
  const errs = validateFormValues(form, CREATE_VALIDATION_RULES);
  if (Object.keys(errs).length > 0) {
    fieldErrors.value = errs;
    return;
  }
  fieldErrors.value = {};
  actionError.value = null;
  try {
    await createCtrl.mutateAsync({ input: { body: { ${createInputExpr} } }, execution: { idempotencyKey: crypto.randomUUID() } });
    Object.assign(form, { ${formDefaultsExpr || 'title: ""'} });
  } catch (err) {
    actionError.value = formatApiError(err);
  }
}` : ""}

${hasUpdate ? `function startEditing(row: RowItem) {
  editingId.value = String(row.id);
  editFieldErrors.value = {};
  Object.assign(editForm, { ${editInitFromRowExpr} });
}

async function handleSaveUpdate(row: RowItem) {
  const errs = validateFormValues(editForm, EDIT_VALIDATION_RULES);
  if (Object.keys(errs).length > 0) {
    editFieldErrors.value = errs;
    return;
  }
  ${needsEditFirstFieldTrimGuard ? `if (!String(editForm.${firstLabelField} ?? "").trim()) return;` : ""}
  const rowId = String(row.id);
  editFieldErrors.value = {};
  actionError.value = null;
  optimisticUpdated.value = { ...optimisticUpdated.value, [rowId]: { ...editForm } as Partial<RowItem> };
  try {
    await updateCtrl.mutateAsync({
      input: { params: { id: rowId }, body: { ${editInputExpr}${updateVersionExpr} } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
    editingId.value = null;
    Object.assign(editForm, { ${editDefaultsExpr || 'title: ""'} });
  } catch (err) {
    actionError.value = formatApiError(err);
  } finally {
    const next = { ...optimisticUpdated.value };
    delete next[rowId];
    optimisticUpdated.value = next;
  }
}` : ""}

${hasDelete ? `async function executeDeleteRows(targets: readonly RowItem[]) {
  if (targets.length === 0) return;
  actionError.value = null;
  const targetIds = targets.map((r) => String(r.id));
  pendingDeleteRows.value = [];
  optimisticDeletedIds.value = [...new Set([...optimisticDeletedIds.value, ...targetIds])];
  const removedIds: string[] = [];
  try {
    for (const row of targets) {
      await deleteCtrl.mutateAsync({
        input: { params: { id: String(row.id) } },
        execution: { idempotencyKey: crypto.randomUUID() },
      });
      removedIds.push(String(row.id));
    }
    selectedIds.value = selectedIds.value.filter((id) => !removedIds.includes(id));
  } catch (err) {
    optimisticDeletedIds.value = optimisticDeletedIds.value.filter((id) => !targetIds.includes(id));
    actionError.value = formatApiError(err);
  } finally {
    optimisticDeletedIds.value = optimisticDeletedIds.value.filter((id) => !removedIds.includes(id));
  }
}` : ""}

${hasApprove ? `async function handleApprove(row: RowItem) {
  const rowId = String(row.id);
  actionError.value = null;
  optimisticUpdated.value = { ...optimisticUpdated.value, [rowId]: { state: "approved", status: "approved" } };
  try {
    await approveCtrl.mutateAsync({
      input: { params: { id: rowId }, ...(${approvePayload}) },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
  } catch (err) {
    actionError.value = formatApiError(err);
  } finally {
    const next = { ...optimisticUpdated.value };
    delete next[rowId];
    optimisticUpdated.value = next;
  }
}

async function handleBulkApprove() {
  const targets = rows.value.filter((r) => selectedIds.value.includes(String(r.id)));
  for (const row of targets) {
    await handleApprove(row);
  }
  selectedIds.value = [];
}` : ""}

${hasDetail ? `async function openDetailById(key: string, fallbackRow?: RowItem) {
  detailRowId.value = key;
  detailLoading.value = true;
  try {
    const fetched = await apiClient.${input.controllerKey}.detail({ params: { id: key } });
    detailRecord.value = (fetched && typeof fetched === "object" ? (fetched as RowItem) : null) ?? fallbackRow ?? null;
  } catch {
    detailRecord.value = fallbackRow ?? null;
  } finally {
    detailLoading.value = false;
  }
}

async function handleToggleDetail(row: RowItem) {
  const key = String(row.id);
  if (detailRowId.value === key) {
    detailRowId.value = null;
    detailRecord.value = null;
    window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)});
    return;
  }
  window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)}, key);
  await openDetailById(key, row);
}

function syncDetailFromHash() {
  const route = parseSliceHashRoute(window.location.hash, "");
  if (route.slug === ${JSON.stringify(input.slug)} && route.detailId) {
    if (detailRowId.value !== route.detailId) {
      void openDetailById(route.detailId);
    }
  } else if (detailRowId.value !== null) {
    detailRowId.value = null;
    detailRecord.value = null;
  }
}` : ""}

function handleWindowKeyDown(event: KeyboardEvent) {
  if (event.key === "Escape") {
    ${hasDelete ? `if (pendingDeleteRows.value.length > 0) { pendingDeleteRows.value = []; return; }` : ""}
    ${hasDetail ? `if (detailRowId.value !== null) { detailRowId.value = null; detailRecord.value = null; window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)}); return; }` : ""}
    ${hasUpdate ? `if (editingId.value !== null) { editingId.value = null; return; }` : ""}
  }
  if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey) {
    const tag = (document.activeElement as { tagName?: string } | null)?.tagName ?? "";
    if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
      ${hasList ? `event.preventDefault();\n      searchInputRef.value?.focus();` : ""}
    }
  }
}

onMounted(() => {
  ${hasDetail ? `syncDetailFromHash();\n  window.addEventListener("hashchange", syncDetailFromHash);` : ""}
  window.addEventListener("keydown", handleWindowKeyDown);
});

onUnmounted(() => {
  ${hasDetail ? `window.removeEventListener("hashchange", syncDetailFromHash);` : ""}
  window.removeEventListener("keydown", handleWindowKeyDown);
});

${incomingRels.length > 0 ? `async function handleToggleRelated(row: RowItem) {
  const key = String(row.id);
  if (expandedRowId.value === key) {
    expandedRowId.value = null;
    return;
  }
  expandedRowId.value = key;
  const loaded: { readonly label: string }[] = [];
  ${incomingRels.map((rel) => `{
    const res = await supabase.from(${JSON.stringify(rel.childTable)}).select("*").eq(${JSON.stringify(rel.fkColumn)}, row.id);
    if (!res.error && Array.isArray(res.data)) {
      for (const item of extractRelationOptions(res.data, "id", ${JSON.stringify(rel.labelField)})) {
        loaded.push({ label: \`${rel.childModel}: \${item.label}\` });
      }
    }
  }`).join("\n  ")}
  relatedRows.value = { ...relatedRows.value, [key]: loaded };
}` : ""}

${storageBucket ? `async function handleFileUpload(event: Event) {
  const inputEl = event.target as HTMLInputElement | null;
  const file = inputEl?.files?.[0];
  if (!file) return;
  actionError.value = null;
  const { data: sessData } = await supabase.auth.getSession();
  const tenantFolder = String(sessData.session?.user.app_metadata?.["tenant_id"] ?? props.userKey);
  const objectPath = \`\${tenantFolder}/\${crypto.randomUUID()}-\${file.name}\`;
  const up = await supabase.storage.from(${JSON.stringify(storageBucket)}).upload(objectPath, file);
  if (up.error) {
    actionError.value = up.error.message;
    return;
  }
  const signed = await supabase.storage.from(${JSON.stringify(storageBucket)}).createSignedUrl(objectPath, 3600);
  if (signed.error) {
    actionError.value = signed.error.message;
    return;
  }
  uploadedSignedUrl.value = signed.data.signedUrl;
}` : ""}
</script>

<template>
  <div data-testid="slice-panel" class="rounded-xl border border-slate-800 bg-[var(--sc-surface,#0f172a)] p-4 space-y-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div class="flex items-center gap-3">
        <h3 class="text-sm font-semibold text-white">${input.className}</h3>
        <div class="inline-flex rounded-lg border border-slate-800 bg-slate-950 p-0.5 text-xs">
          <button data-testid="slice-view-list" type="button" @click="viewMode = 'cards'" :class="viewMode === 'cards' ? 'rounded bg-slate-800 px-2 py-0.5 text-white' : 'px-2 py-0.5 text-slate-400'">Cards</button>
          <button data-testid="slice-view-table" type="button" @click="viewMode = 'table'" :class="viewMode === 'table' ? 'rounded bg-slate-800 px-2 py-0.5 text-white' : 'px-2 py-0.5 text-slate-400'">Table</button>
        </div>
      </div>
      ${storageBucket ? `<label class="cursor-pointer rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800">
        Upload to ${storageBucket}
        <input data-testid="slice-upload-input" type="file" class="hidden" @change="handleFileUpload" />
      </label>` : ""}
    </div>
    ${storageBucket ? `<div v-if="uploadedSignedUrl" data-testid="slice-signed-url" class="text-xs text-emerald-300 truncate">Signed URL: <a :href="uploadedSignedUrl" target="_blank" rel="noreferrer" class="underline">{{ uploadedSignedUrl }}</a></div>` : ""}
    ${hasCreate ? `<form novalidate data-testid="slice-create-form" @submit.prevent="handleCreate" class="flex flex-wrap items-center gap-2">
      ${formFields.map((f) => renderVueField(f, "create")).join("\n      ")}
      <button data-testid="slice-create-submit" type="submit" class="rounded-lg bg-emerald-500 px-3 py-1.5 text-sm font-medium text-slate-950">Create</button>
    </form>
    <div v-if="Object.keys(fieldErrors).length > 0" class="flex flex-wrap gap-2 text-xs text-rose-300">
      <span v-for="(msg, field) in fieldErrors" :key="String(field)" :data-testid="'slice-field-error-' + String(field)" role="alert">{{ msg }}</span>
    </div>` : ""}
    <div v-if="actionError" data-testid="slice-error" class="rounded border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">{{ actionError }}</div>
    ${hasList ? `<div class="flex flex-wrap items-center gap-2">
      <label class="flex items-center gap-1.5 text-xs text-slate-400">
        <input data-testid="slice-select-all" type="checkbox" :checked="allSelected" @change="selectedIds = toggleSelectAllRows(selectedIds, visibleIds)" />
        All
      </label>
      <input
        ref="searchInputRef"
        data-testid="slice-search-input"
        type="search"
        v-model="searchQuery"
        @input="pageOffset = 0"
        placeholder=${JSON.stringify(`Search ${input.className}...`)}
        aria-label="search"
        class="min-w-36 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white"
      />
      <select
        data-testid="slice-sort-by"
        v-model="sortBy"
        @change="pageOffset = 0"
        aria-label="sort-by"
        class="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
      >
        ${sortOptionTags}
      </select>
      <select
        data-testid="slice-sort-dir"
        v-model="sortDir"
        @change="pageOffset = 0"
        aria-label="sort-dir"
        class="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
      >
        <option value="asc">asc</option>
        <option value="desc">desc</option>
      </select>
    </div>` : ""}
    <div v-if="selectedIds.length > 0" data-testid="slice-bulk-bar" class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-950/20 px-3 py-2 text-xs text-slate-200">
      <span>{{ selectedIds.length }} selected</span>
      <div class="flex items-center gap-2">
        ${hasApprove ? `<button data-testid="slice-bulk-approve-btn" type="button" @click="handleBulkApprove" class="rounded border border-emerald-500/40 px-2.5 py-1 text-emerald-300">Approve Selected</button>` : ""}
        ${hasDelete ? `<button data-testid="slice-bulk-delete-btn" type="button" @click="pendingDeleteRows = rows.filter((r) => selectedIds.includes(String(r.id)))" class="rounded border border-rose-500/40 px-2.5 py-1 text-rose-300">Delete Selected</button>` : ""}
        <button type="button" @click="selectedIds = []" class="rounded border border-slate-700 px-2 py-1 text-slate-300">Clear</button>
      </div>
    </div>
    <div v-if="rows.length === 0 && !isInitialLoading" data-testid="slice-empty-state" class="rounded-lg border border-dashed border-slate-800 px-4 py-6 text-center text-xs text-slate-400">
      No ${input.className} records yet. Create your first item above.
    </div>
    <div v-else-if="viewMode === 'table'" class="overflow-x-auto rounded-lg border border-slate-800">
      <table data-testid="slice-table" class="w-full text-left text-xs text-slate-200">
        <thead class="bg-slate-950 text-slate-400">
          <tr>
            <th class="w-8 px-3 py-2"></th>
            ${tableSortColumns.map((col) => `<th class="px-3 py-2"><button data-testid=${JSON.stringify(`slice-col-sort-${col}`)} type="button" ${hasList ? `@click="handleColumnSort('${col}')"` : ""} class="font-medium hover:text-white">${col}</button></th>`).join("\n            ")}
            <th class="px-3 py-2">status</th>
            <th class="px-3 py-2 text-right">actions</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-800 bg-slate-950/60">
          <tr v-for="row in rows" :key="String(row.id)" data-testid="slice-table-row">
            <td class="px-3 py-2"><input data-testid="slice-select-row" type="checkbox" :checked="selectedIds.includes(String(row.id))" @change="selectedIds = toggleRowSelection(selectedIds, String(row.id))" /></td>
            <td class="px-3 py-2 font-medium text-white">{{ String(row[${JSON.stringify(firstLabelField)}] ?? row.id) }}</td>
            ${secondaryDisplayFields.map((f) => `<td class="px-3 py-2 text-slate-300">{{ formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)}) }}</td>`).join("\n            ")}
            <td class="px-3 py-2"><span v-if="Boolean(row.state ?? row.status)" data-testid="slice-row-status" :class="statusBadgeClass(row.state ?? row.status)">{{ String(row.state ?? row.status ?? "") }}</span></td>
            <td class="px-3 py-2 text-right space-x-1">
              ${hasDetail ? `<button data-testid="slice-detail-btn" type="button" @click="handleToggleDetail(row)" class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300">{{ detailRowId === String(row.id) ? "Hide" : "Details" }}</button>` : ""}
              ${hasUpdate ? `<button data-testid="slice-edit-btn" type="button" @click="viewMode = 'cards'; startEditing(row)" class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-200">Edit</button>` : ""}
              ${hasApprove ? `<button data-testid="slice-approve-btn" type="button" @click="handleApprove(row)" class="rounded border border-emerald-500/40 px-2 py-0.5 text-xs text-emerald-300">Approve</button>` : ""}
              ${hasDelete ? `<button data-testid="slice-delete-btn" type="button" @click="pendingDeleteRows = [row]" class="rounded border border-rose-500/40 px-2 py-0.5 text-xs text-rose-300">Delete</button>` : ""}
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <ul v-else class="space-y-2">
      <li v-for="row in rows" :key="String(row.id)" data-testid="slice-row" class="flex flex-col gap-2 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-sm">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <div class="flex items-start gap-2.5 flex-1">
            <input data-testid="slice-select-row" type="checkbox" :checked="selectedIds.includes(String(row.id))" @change="selectedIds = toggleRowSelection(selectedIds, String(row.id))" class="mt-1" />
            ${hasUpdate ? `<div v-if="editingId === String(row.id)" data-testid="slice-edit-form" class="flex flex-wrap flex-1 items-center gap-2">
              ${effectiveEditFields.map((f) => renderVueField(f, "edit")).join("\n              ")}
              <button data-testid="slice-save-btn" type="button" @click="handleSaveUpdate(row)" class="rounded border border-emerald-500/40 px-2 py-1 text-xs text-emerald-300">Save</button>
              <button type="button" @click="editingId = null; editFieldErrors = {}" class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">Cancel</button>
              <span v-for="(msg, field) in editFieldErrors" :key="String(field)" :data-testid="'slice-edit-error-' + String(field)" role="alert" class="text-xs text-rose-300">{{ msg }}</span>
            </div>
            <div v-else class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-medium text-white">{{ String(row[${JSON.stringify(firstLabelField)}] ?? row.id) }}</span>
                <span v-if="Boolean(row.state ?? row.status)" data-testid="slice-row-status" :class="statusBadgeClass(row.state ?? row.status)">{{ String(row.state ?? row.status ?? "") }}</span>
              </div>
              ${secondaryDisplayFields.length > 0 ? `<div data-testid="slice-row-meta" class="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-400">
                ${secondaryDisplayFields.map((f) => `<span>${f.name}: <strong class="text-slate-200">{{ formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)}) }}</strong></span>`).join("\n                ")}
              </div>` : ""}
            </div>` : `<div class="space-y-1">
              <div class="flex flex-wrap items-center gap-2">
                <span class="font-medium text-white">{{ String(row[${JSON.stringify(firstLabelField)}] ?? row.id) }}</span>
                <span v-if="Boolean(row.state ?? row.status)" data-testid="slice-row-status" :class="statusBadgeClass(row.state ?? row.status)">{{ String(row.state ?? row.status ?? "") }}</span>
              </div>
              ${secondaryDisplayFields.length > 0 ? `<div data-testid="slice-row-meta" class="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-400">
                ${secondaryDisplayFields.map((f) => `<span>${f.name}: <strong class="text-slate-200">{{ formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)}) }}</strong></span>`).join("\n                ")}
              </div>` : ""}
            </div>`}
          </div>
          <div class="flex items-center gap-1.5">
            ${hasDetail ? `<button data-testid="slice-detail-btn" type="button" @click="handleToggleDetail(row)" class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">{{ detailRowId === String(row.id) ? "Hide" : "Details" }}</button>` : ""}
            ${incomingRels.length > 0 ? `<button data-testid="slice-related-btn" type="button" @click="handleToggleRelated(row)" class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">Related</button>` : ""}
            ${hasUpdate ? `<button data-testid="slice-edit-btn" type="button" @click="startEditing(row)" class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-200">Edit</button>` : ""}
            ${hasApprove ? `<button data-testid="slice-approve-btn" type="button" @click="handleApprove(row)" class="rounded border border-emerald-500/40 px-2.5 py-1 text-xs text-emerald-300">Approve</button>` : ""}
            ${hasDelete ? `<button data-testid="slice-delete-btn" type="button" @click="pendingDeleteRows = [row]" class="rounded border border-rose-500/40 px-2 py-1 text-xs text-rose-300">Delete</button>` : ""}
          </div>
        </div>
        ${hasDetail ? `<div v-if="detailRowId === String(row.id)" data-testid="slice-detail-drawer" class="rounded border border-slate-800 bg-slate-900/80 px-3 py-2 text-xs text-slate-300 space-y-2">
          <div v-if="detailLoading">Loading details...</div>
          <dl v-else class="grid grid-cols-2 gap-x-4 gap-y-1">
            ${allDetailFields.map((f) => `<div class="flex items-center justify-between gap-2"><dt class="text-slate-400">${f.name}</dt><dd class="text-slate-100">{{ formatFieldValue((detailRecord ?? row)[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)}) }}</dd></div>`).join("\n            ")}
          </dl>
        </div>` : ""}
        ${incomingRels.length > 0 ? `<div v-if="expandedRowId === String(row.id)" data-testid="slice-related-list" class="rounded border border-slate-800 bg-slate-900/70 px-2.5 py-1.5 text-xs text-slate-300 space-y-1">
          <div v-if="(relatedRows[String(row.id)] ?? []).length === 0">No related items.</div>
          <div v-for="(item, idx) in (relatedRows[String(row.id)] ?? [])" :key="idx">{{ item.label }}</div>
        </div>` : ""}
      </li>
    </ul>
    ${hasDelete ? `<div v-if="pendingDeleteRows.length > 0" role="dialog" aria-modal="true" data-testid="slice-confirm-dialog" class="rounded-lg border border-rose-500/40 bg-slate-950 p-3 text-xs text-slate-200 flex flex-wrap items-center justify-between gap-2">
      <span>Confirm deletion of {{ pendingDeleteRows.length }} ${input.className} record(s)?</span>
      <div class="flex items-center gap-2">
        <button data-testid="slice-confirm-cancel" type="button" @click="pendingDeleteRows = []" class="rounded border border-slate-700 px-2.5 py-1 text-slate-300">Cancel</button>
        <button data-testid="slice-confirm-ok" type="button" @click="executeDeleteRows(pendingDeleteRows)" class="rounded bg-rose-500 px-2.5 py-1 font-medium text-white">Confirm Delete</button>
      </div>
    </div>` : ""}
    ${hasList ? `<div class="flex items-center justify-between text-xs text-slate-400">
      <button data-testid="slice-page-prev" type="button" :disabled="pageOffset === 0" @click="pageOffset = Math.max(0, pageOffset - PAGE_SIZE)" class="rounded border border-slate-700 px-2 py-1 text-slate-200 disabled:opacity-40">Prev</button>
      <span data-testid="slice-page-indicator">Page {{ Math.floor(pageOffset / PAGE_SIZE) + 1 }}</span>
      <button data-testid="slice-page-next" type="button" :disabled="rows.length < PAGE_SIZE" @click="pageOffset += PAGE_SIZE" class="rounded border border-slate-700 px-2 py-1 text-slate-200 disabled:opacity-40">Next</button>
    </div>` : ""}
  </div>
</template>
`,
    };
  }

  // Svelte 5 (store-compatible subscription)
  return {
    path,
    content: `<script lang="ts">
import { onDestroy, onMount } from "svelte";
import { createProcedureMutationController, createProcedureQuerySubscription, type ProcedureQuerySnapshot } from "@supacloud/query";
import { ${hasDetail ? "apiClient, " : ""}bindSliceRealtime, createUserApi, formatApiError, queryClient } from "../../lib/api";
import { ${primitiveImports} } from "../../lib/ui-primitives";
${needsSupabaseImport ? 'import { supabase } from "../../lib/supabase";\n' : ""}${relationTypeBlock}
interface CreateFormState {
${formInterfaceFields || "  title: string;"}
}

interface EditFormState {
${editInterfaceFields || "  title: string;"}
}

type RowItem = ${rowType};
${hasCreate ? `const CREATE_VALIDATION_RULES: readonly FieldValidationRule[] = ${createRulesLiteral};` : ""}
${hasUpdate ? `const EDIT_VALIDATION_RULES: readonly FieldValidationRule[] = ${editRulesLiteral};` : ""}
let { userKey }: { userKey: string } = $props();
const api = createUserApi(userKey);
let form = $state<CreateFormState>({ ${formDefaultsExpr || 'title: ""'} });
let actionError = $state<string | null>(null);
${hasCreate ? "let fieldErrors = $state<Record<string, string>>({});" : ""}
${hasUpdate ? "let editFieldErrors = $state<Record<string, string>>({});" : ""}
let viewMode = $state<"cards" | "table">("cards");
let selectedIds = $state<string[]>([]);
let optimisticUpdated = $state<Record<string, Partial<RowItem>>>({});
let optimisticDeletedIds = $state<string[]>([]);
${hasList ? "let searchInputEl = $state<HTMLInputElement | null>(null);" : ""}
${hasDelete ? `let pendingDeleteRows = $state<RowItem[]>([]);` : ""}
${hasUpdate ? `let editingId = $state<string | null>(null);\nlet editForm = $state<EditFormState>({ ${editDefaultsExpr || 'title: ""'} });` : ""}
${storageBucket ? 'let uploadedSignedUrl = $state<string | null>(null);' : ""}
${outgoingRels.length > 0 ? 'let relationOptions = $state<Record<string, readonly RelationOption[]>>({});' : ""}
${incomingRels.length > 0 ? 'let expandedRowId = $state<string | null>(null);\nlet relatedRows = $state<Record<string, readonly { readonly label: string }[]>>({});' : ""}
${hasDetail ? `let detailRowId = $state<string | null>(null);\nlet detailRecord = $state<RowItem | null>(null);\nlet detailLoading = $state(false);` : ""}
${outgoingRels.length > 0 ? `onMount(() => {
  let active = true;
  void (async () => {
    const next: Record<string, readonly RelationOption[]> = {};
    ${outgoingRels.map((rel) => `{
      const res = await supabase.from(${JSON.stringify(rel.targetTable)}).select(${JSON.stringify(`${rel.targetColumn}, ${rel.labelField}`)});
      if (!res.error && Array.isArray(res.data)) {
        next[${JSON.stringify(rel.fieldName)}] = extractRelationOptions(res.data, ${JSON.stringify(rel.targetColumn)}, ${JSON.stringify(rel.labelField)});
      }
    }`).join("\n    ")}
    if (active) relationOptions = next;
  })();
  return () => { active = false; };
});` : ""}
${hasList ? `let searchQuery = $state("");
let sortBy = $state<string>(${JSON.stringify(defaultSortField)});
let sortDir = $state<"asc" | "desc">("asc");
let pageOffset = $state(0);
const PAGE_SIZE = 20;
let listState = $state<ProcedureQuerySnapshot<unknown>>({
  data: undefined,
  error: null,
  status: "pending",
  isPending: true,
  isFetching: true,
  isError: false,
  isSuccess: false,
});
$effect(() => {
  const trimmed = searchQuery.trim();
  const listSub = createProcedureQuerySubscription(
    queryClient,
    api.${input.controllerKey}.query.queryOptions({
      query: {
        ...(trimmed ? { q: trimmed } : {}),
        sortBy,
        sortDir,
        limit: String(PAGE_SIZE),
        offset: String(pageOffset),
      },
    }),
  );
  const unsub = listSub.subscribe((snap) => { listState = snap; });
  return () => {
    unsub();
    listSub.destroy();
  };
});
const rt = bindSliceRealtime({
  userKey,
  schema: ${JSON.stringify(modelSchema)},
  table: ${JSON.stringify(modelTable)},
  tags: [${JSON.stringify(`${input.slug}.list`)}, ${JSON.stringify(`${input.slug}.detail`)}],
});` : ""}
${hasCreate ? `const createCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.create.mutationOptions({ queryClient }));` : ""}
${hasUpdate ? `const updateCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.update.mutationOptions({ queryClient }));` : ""}
${hasDelete ? `const deleteCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.remove.mutationOptions({ queryClient }));` : ""}
${hasApprove ? `const approveCtrl = createProcedureMutationController(queryClient, api.${input.controllerKey}.approve.mutationOptions({ queryClient }));` : ""}

onDestroy(() => {
  ${hasList ? "void rt.unsubscribe();" : ""}
  ${hasCreate ? "createCtrl.destroy();" : ""}
  ${hasUpdate ? "updateCtrl.destroy();" : ""}
  ${hasDelete ? "deleteCtrl.destroy();" : ""}
  ${hasApprove ? "approveCtrl.destroy();" : ""}
});

${hasList ? `function handleColumnSort(col: string) {
  if (sortBy === col) {
    sortDir = sortDir === "asc" ? "desc" : "asc";
  } else {
    sortBy = col;
    sortDir = "asc";
  }
  pageOffset = 0;
}` : ""}

${hasCreate ? `async function handleCreate(event: SubmitEvent) {
  event.preventDefault();
  const errs = validateFormValues(form, CREATE_VALIDATION_RULES);
  if (Object.keys(errs).length > 0) {
    fieldErrors = errs;
    return;
  }
  fieldErrors = {};
  actionError = null;
  try {
    await createCtrl.mutateAsync({ input: { body: { ${createInputExpr} } }, execution: { idempotencyKey: crypto.randomUUID() } });
    form = { ${formDefaultsExpr || 'title: ""'} };
  } catch (err) {
    actionError = formatApiError(err);
  }
}` : ""}

${hasUpdate ? `function startEditing(row: RowItem) {
  editingId = String(row.id);
  editFieldErrors = {};
  editForm = { ${editInitFromRowExpr} };
}

async function handleSaveUpdate(row: RowItem) {
  const errs = validateFormValues(editForm, EDIT_VALIDATION_RULES);
  if (Object.keys(errs).length > 0) {
    editFieldErrors = errs;
    return;
  }
  ${needsEditFirstFieldTrimGuard ? `if (!String(editForm.${firstLabelField} ?? "").trim()) return;` : ""}
  const rowId = String(row.id);
  editFieldErrors = {};
  actionError = null;
  optimisticUpdated = { ...optimisticUpdated, [rowId]: { ...editForm } as Partial<RowItem> };
  try {
    await updateCtrl.mutateAsync({
      input: { params: { id: rowId }, body: { ${editInputExpr}${updateVersionExpr} } },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
    editingId = null;
    editForm = { ${editDefaultsExpr || 'title: ""'} };
  } catch (err) {
    actionError = formatApiError(err);
  } finally {
    const next = { ...optimisticUpdated };
    delete next[rowId];
    optimisticUpdated = next;
  }
}` : ""}

${hasDelete ? `async function executeDeleteRows(targets: readonly RowItem[]) {
  if (targets.length === 0) return;
  actionError = null;
  const targetIds = targets.map((r) => String(r.id));
  pendingDeleteRows = [];
  optimisticDeletedIds = [...new Set([...optimisticDeletedIds, ...targetIds])];
  const removedIds: string[] = [];
  try {
    for (const row of targets) {
      await deleteCtrl.mutateAsync({
        input: { params: { id: String(row.id) } },
        execution: { idempotencyKey: crypto.randomUUID() },
      });
      removedIds.push(String(row.id));
    }
    selectedIds = selectedIds.filter((id) => !removedIds.includes(id));
  } catch (err) {
    optimisticDeletedIds = optimisticDeletedIds.filter((id) => !targetIds.includes(id));
    actionError = formatApiError(err);
  } finally {
    optimisticDeletedIds = optimisticDeletedIds.filter((id) => !removedIds.includes(id));
  }
}` : ""}

${hasApprove ? `async function handleApprove(row: RowItem) {
  const rowId = String(row.id);
  actionError = null;
  optimisticUpdated = { ...optimisticUpdated, [rowId]: { state: "approved", status: "approved" } };
  try {
    await approveCtrl.mutateAsync({
      input: { params: { id: rowId }, ...(${approvePayload}) },
      execution: { idempotencyKey: crypto.randomUUID() },
    });
  } catch (err) {
    actionError = formatApiError(err);
  } finally {
    const next = { ...optimisticUpdated };
    delete next[rowId];
    optimisticUpdated = next;
  }
}

async function handleBulkApprove() {
  const targets = rows.filter((r) => selectedIds.includes(String(r.id)));
  for (const row of targets) {
    await handleApprove(row);
  }
  selectedIds = [];
}` : ""}

${hasDetail ? `async function openDetailById(key: string, fallbackRow?: RowItem) {
  detailRowId = key;
  detailLoading = true;
  try {
    const fetched = await apiClient.${input.controllerKey}.detail({ params: { id: key } });
    detailRecord = (fetched && typeof fetched === "object" ? (fetched as RowItem) : null) ?? fallbackRow ?? null;
  } catch {
    detailRecord = fallbackRow ?? null;
  } finally {
    detailLoading = false;
  }
}

async function handleToggleDetail(row: RowItem) {
  const key = String(row.id);
  if (detailRowId === key) {
    detailRowId = null;
    detailRecord = null;
    window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)});
    return;
  }
  window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)}, key);
  await openDetailById(key, row);
}` : ""}

onMount(() => {
  ${hasDetail ? `const syncDetailFromHash = () => {
    const route = parseSliceHashRoute(window.location.hash, "");
    if (route.slug === ${JSON.stringify(input.slug)} && route.detailId) {
      if (detailRowId !== route.detailId) {
        void openDetailById(route.detailId);
      }
    } else if (detailRowId !== null) {
      detailRowId = null;
      detailRecord = null;
    }
  };
  syncDetailFromHash();
  window.addEventListener("hashchange", syncDetailFromHash);` : ""}
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      ${hasDelete ? `if (pendingDeleteRows.length > 0) { pendingDeleteRows = []; return; }` : ""}
      ${hasDetail ? `if (detailRowId !== null) { detailRowId = null; detailRecord = null; window.location.hash = buildSliceHashRoute(${JSON.stringify(input.slug)}); return; }` : ""}
      ${hasUpdate ? `if (editingId !== null) { editingId = null; return; }` : ""}
    }
    if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey) {
      const tag = (document.activeElement as { tagName?: string } | null)?.tagName ?? "";
      if (tag !== "INPUT" && tag !== "TEXTAREA" && tag !== "SELECT") {
        ${hasList ? `event.preventDefault();\n        searchInputEl?.focus();` : ""}
      }
    }
  };
  window.addEventListener("keydown", onKeyDown);
  return () => {
    ${hasDetail ? `window.removeEventListener("hashchange", syncDetailFromHash);` : ""}
    window.removeEventListener("keydown", onKeyDown);
  };
});

${incomingRels.length > 0 ? `async function handleToggleRelated(row: RowItem) {
  const key = String(row.id);
  if (expandedRowId === key) {
    expandedRowId = null;
    return;
  }
  expandedRowId = key;
  const loaded: { readonly label: string }[] = [];
  ${incomingRels.map((rel) => `{
    const res = await supabase.from(${JSON.stringify(rel.childTable)}).select("*").eq(${JSON.stringify(rel.fkColumn)}, row.id);
    if (!res.error && Array.isArray(res.data)) {
      for (const item of extractRelationOptions(res.data, "id", ${JSON.stringify(rel.labelField)})) {
        loaded.push({ label: \`${rel.childModel}: \${item.label}\` });
      }
    }
  }`).join("\n  ")}
  relatedRows = { ...relatedRows, [key]: loaded };
}` : ""}

${storageBucket ? `async function handleFileUpload(event: Event) {
  const inputEl = event.currentTarget as HTMLInputElement | null;
  const file = inputEl?.files?.[0];
  if (!file) return;
  actionError = null;
  const { data: sessData } = await supabase.auth.getSession();
  const tenantFolder = String(sessData.session?.user.app_metadata?.["tenant_id"] ?? userKey);
  const objectPath = \`\${tenantFolder}/\${crypto.randomUUID()}-\${file.name}\`;
  const up = await supabase.storage.from(${JSON.stringify(storageBucket)}).upload(objectPath, file);
  if (up.error) {
    actionError = up.error.message;
    return;
  }
  const signed = await supabase.storage.from(${JSON.stringify(storageBucket)}).createSignedUrl(objectPath, 3600);
  if (signed.error) {
    actionError = signed.error.message;
    return;
  }
  uploadedSignedUrl = signed.data.signedUrl;
}` : ""}

${hasList ? `let serverRows = $derived(Array.isArray(listState.data) ? (listState.data as RowItem[]) : []);
let rows = $derived(applyOptimisticRows(serverRows, { updated: optimisticUpdated, deletedIds: optimisticDeletedIds }));
let isInitialLoading = $derived(listState.isPending && serverRows.length === 0);` : `const rows: RowItem[] = (void optimisticUpdated, void optimisticDeletedIds, []);
let isInitialLoading = $derived(false);`}
let visibleIds = $derived(rows.map((r) => String(r.id)));
let allSelected = $derived(visibleIds.length > 0 && visibleIds.every((id) => selectedIds.includes(id)));
</script>

<div data-testid="slice-panel" class="rounded-xl border border-slate-800 bg-[var(--sc-surface,#0f172a)] p-4 space-y-4">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <div class="flex items-center gap-3">
      <h3 class="text-sm font-semibold text-white">${input.className}</h3>
      <div class="inline-flex rounded-lg border border-slate-800 bg-slate-950 p-0.5 text-xs">
        <button data-testid="slice-view-list" type="button" onclick={() => { viewMode = "cards"; }} class={viewMode === "cards" ? "rounded bg-slate-800 px-2 py-0.5 text-white" : "px-2 py-0.5 text-slate-400"}>Cards</button>
        <button data-testid="slice-view-table" type="button" onclick={() => { viewMode = "table"; }} class={viewMode === "table" ? "rounded bg-slate-800 px-2 py-0.5 text-white" : "px-2 py-0.5 text-slate-400"}>Table</button>
      </div>
    </div>
    ${storageBucket ? `<label class="cursor-pointer rounded border border-slate-700 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-800">
      Upload to ${storageBucket}
      <input data-testid="slice-upload-input" type="file" class="hidden" onchange={handleFileUpload} />
    </label>` : ""}
  </div>
  ${storageBucket ? `{#if uploadedSignedUrl}<div data-testid="slice-signed-url" class="text-xs text-emerald-300 truncate">Signed URL: <a href={uploadedSignedUrl} target="_blank" rel="noreferrer" class="underline">{uploadedSignedUrl}</a></div>{/if}` : ""}
  ${hasCreate ? `<form novalidate data-testid="slice-create-form" onsubmit={handleCreate} class="flex flex-wrap items-center gap-2">
    ${formFields.map((f) => renderSvelteField(f, "create")).join("\n    ")}
    <button data-testid="slice-create-submit" type="submit" class="rounded-lg bg-emerald-500 px-3 py-1.5 text-sm font-medium text-slate-950">Create</button>
  </form>
  {#if Object.keys(fieldErrors).length > 0}
    <div class="flex flex-wrap gap-2 text-xs text-rose-300">
      {#each Object.entries(fieldErrors) as [field, msg] (field)}
        <span data-testid={"slice-field-error-" + field} role="alert">{msg}</span>
      {/each}
    </div>
  {/if}` : ""}
  {#if actionError}
    <div data-testid="slice-error" class="rounded border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs text-rose-200">{actionError}</div>
  {/if}
  ${hasList ? `<div class="flex flex-wrap items-center gap-2">
    <label class="flex items-center gap-1.5 text-xs text-slate-400">
      <input data-testid="slice-select-all" type="checkbox" checked={allSelected} onchange={() => { selectedIds = toggleSelectAllRows(selectedIds, visibleIds); }} />
      All
    </label>
    <input
      bind:this={searchInputEl}
      data-testid="slice-search-input"
      type="search"
      bind:value={searchQuery}
      oninput={() => { pageOffset = 0; }}
      placeholder=${JSON.stringify(`Search ${input.className}...`)}
      aria-label="search"
      class="min-w-36 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 text-sm text-white"
    />
    <select
      data-testid="slice-sort-by"
      bind:value={sortBy}
      onchange={() => { pageOffset = 0; }}
      aria-label="sort-by"
      class="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
    >
      ${sortOptionTags}
    </select>
    <select
      data-testid="slice-sort-dir"
      bind:value={sortDir}
      onchange={() => { pageOffset = 0; }}
      aria-label="sort-dir"
      class="rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-white"
    >
      <option value="asc">asc</option>
      <option value="desc">desc</option>
    </select>
  </div>` : ""}
  {#if selectedIds.length > 0}
    <div data-testid="slice-bulk-bar" class="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-emerald-500/30 bg-emerald-950/20 px-3 py-2 text-xs text-slate-200">
      <span>{selectedIds.length} selected</span>
      <div class="flex items-center gap-2">
        ${hasApprove ? `<button data-testid="slice-bulk-approve-btn" type="button" onclick={() => void handleBulkApprove()} class="rounded border border-emerald-500/40 px-2.5 py-1 text-emerald-300">Approve Selected</button>` : ""}
        ${hasDelete ? `<button data-testid="slice-bulk-delete-btn" type="button" onclick={() => { pendingDeleteRows = rows.filter((r) => selectedIds.includes(String(r.id))); }} class="rounded border border-rose-500/40 px-2.5 py-1 text-rose-300">Delete Selected</button>` : ""}
        <button type="button" onclick={() => { selectedIds = []; }} class="rounded border border-slate-700 px-2 py-1 text-slate-300">Clear</button>
      </div>
    </div>
  {/if}
  {#if rows.length === 0 && !isInitialLoading}
    <div data-testid="slice-empty-state" class="rounded-lg border border-dashed border-slate-800 px-4 py-6 text-center text-xs text-slate-400">
      No ${input.className} records yet. Create your first item above.
    </div>
  {:else if viewMode === "table"}
    <div class="overflow-x-auto rounded-lg border border-slate-800">
      <table data-testid="slice-table" class="w-full text-left text-xs text-slate-200">
        <thead class="bg-slate-950 text-slate-400">
          <tr>
            <th class="w-8 px-3 py-2"></th>
            ${tableSortColumns.map((col) => `<th class="px-3 py-2"><button data-testid=${JSON.stringify(`slice-col-sort-${col}`)} type="button" ${hasList ? `onclick={() => handleColumnSort(${JSON.stringify(col)})}` : ""} class="font-medium hover:text-white">${col}</button></th>`).join("\n            ")}
            <th class="px-3 py-2">status</th>
            <th class="px-3 py-2 text-right">actions</th>
          </tr>
        </thead>
        <tbody class="divide-y divide-slate-800 bg-slate-950/60">
          {#each rows as row (String(row.id))}
            <tr data-testid="slice-table-row">
              <td class="px-3 py-2"><input data-testid="slice-select-row" type="checkbox" checked={selectedIds.includes(String(row.id))} onchange={() => { selectedIds = toggleRowSelection(selectedIds, String(row.id)); }} /></td>
              <td class="px-3 py-2 font-medium text-white">{String(row[${JSON.stringify(firstLabelField)}] ?? row.id)}</td>
              ${secondaryDisplayFields.map((f) => `<td class="px-3 py-2 text-slate-300">{formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)})}</td>`).join("\n              ")}
              <td class="px-3 py-2">{#if Boolean(row.state ?? row.status)}<span data-testid="slice-row-status" class={statusBadgeClass(row.state ?? row.status)}>{String(row.state ?? row.status ?? "")}</span>{/if}</td>
              <td class="px-3 py-2 text-right space-x-1">
                ${hasDetail ? `<button data-testid="slice-detail-btn" type="button" onclick={() => void handleToggleDetail(row)} class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-300">{detailRowId === String(row.id) ? "Hide" : "Details"}</button>` : ""}
                ${hasUpdate ? `<button data-testid="slice-edit-btn" type="button" onclick={() => { viewMode = "cards"; startEditing(row); }} class="rounded border border-slate-700 px-2 py-0.5 text-xs text-slate-200">Edit</button>` : ""}
                ${hasApprove ? `<button data-testid="slice-approve-btn" type="button" onclick={() => void handleApprove(row)} class="rounded border border-emerald-500/40 px-2 py-0.5 text-xs text-emerald-300">Approve</button>` : ""}
                ${hasDelete ? `<button data-testid="slice-delete-btn" type="button" onclick={() => { pendingDeleteRows = [row]; }} class="rounded border border-rose-500/40 px-2 py-0.5 text-xs text-rose-300">Delete</button>` : ""}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {:else}
    <ul class="space-y-2">
      {#each rows as row (String(row.id))}
        <li data-testid="slice-row" class="flex flex-col gap-2 rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 text-sm">
          <div class="flex flex-wrap items-center justify-between gap-2">
            <div class="flex items-start gap-2.5 flex-1">
              <input data-testid="slice-select-row" type="checkbox" checked={selectedIds.includes(String(row.id))} onchange={() => { selectedIds = toggleRowSelection(selectedIds, String(row.id)); }} class="mt-1" />
              ${hasUpdate ? `{#if editingId === String(row.id)}
                <div data-testid="slice-edit-form" class="flex flex-wrap flex-1 items-center gap-2">
                  ${effectiveEditFields.map((f) => renderSvelteField(f, "edit")).join("\n                  ")}
                  <button data-testid="slice-save-btn" type="button" onclick={() => void handleSaveUpdate(row)} class="rounded border border-emerald-500/40 px-2 py-1 text-xs text-emerald-300">Save</button>
                  <button type="button" onclick={() => { editingId = null; editFieldErrors = {}; }} class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">Cancel</button>
                  {#each Object.entries(editFieldErrors) as [field, msg] (field)}
                    <span data-testid={"slice-edit-error-" + field} role="alert" class="text-xs text-rose-300">{msg}</span>
                  {/each}
                </div>
              {:else}
                <div class="space-y-1">
                  <div class="flex flex-wrap items-center gap-2">
                    <span class="font-medium text-white">{String(row[${JSON.stringify(firstLabelField)}] ?? row.id)}</span>
                    {#if Boolean(row.state ?? row.status)}
                      <span data-testid="slice-row-status" class={statusBadgeClass(row.state ?? row.status)}>{String(row.state ?? row.status ?? "")}</span>
                    {/if}
                  </div>
                  ${secondaryDisplayFields.length > 0 ? `<div data-testid="slice-row-meta" class="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-400">
                    ${secondaryDisplayFields.map((f) => `<span>${f.name}: <strong class="text-slate-200">{formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)})}</strong></span>`).join("\n                    ")}
                  </div>` : ""}
                </div>
              {/if}` : `<div class="space-y-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="font-medium text-white">{String(row[${JSON.stringify(firstLabelField)}] ?? row.id)}</span>
                  {#if Boolean(row.state ?? row.status)}
                    <span data-testid="slice-row-status" class={statusBadgeClass(row.state ?? row.status)}>{String(row.state ?? row.status ?? "")}</span>
                  {/if}
                </div>
                ${secondaryDisplayFields.length > 0 ? `<div data-testid="slice-row-meta" class="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-slate-400">
                  ${secondaryDisplayFields.map((f) => `<span>${f.name}: <strong class="text-slate-200">{formatFieldValue(row[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)})}</strong></span>`).join("\n                  ")}
                </div>` : ""}
              </div>`}
            </div>
            <div class="flex items-center gap-1.5">
              ${hasDetail ? `<button data-testid="slice-detail-btn" type="button" onclick={() => void handleToggleDetail(row)} class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">{detailRowId === String(row.id) ? "Hide" : "Details"}</button>` : ""}
              ${incomingRels.length > 0 ? `<button data-testid="slice-related-btn" type="button" onclick={() => void handleToggleRelated(row)} class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-300">Related</button>` : ""}
              ${hasUpdate ? `<button data-testid="slice-edit-btn" type="button" onclick={() => startEditing(row)} class="rounded border border-slate-700 px-2 py-1 text-xs text-slate-200">Edit</button>` : ""}
              ${hasApprove ? `<button data-testid="slice-approve-btn" type="button" onclick={() => void handleApprove(row)} class="rounded border border-emerald-500/40 px-2.5 py-1 text-xs text-emerald-300">Approve</button>` : ""}
              ${hasDelete ? `<button data-testid="slice-delete-btn" type="button" onclick={() => { pendingDeleteRows = [row]; }} class="rounded border border-rose-500/40 px-2 py-1 text-xs text-rose-300">Delete</button>` : ""}
            </div>
          </div>
          ${hasDetail ? `{#if detailRowId === String(row.id)}
            <div data-testid="slice-detail-drawer" class="rounded border border-slate-800 bg-slate-900/80 px-3 py-2 text-xs text-slate-300 space-y-2">
              {#if detailLoading}
                <div>Loading details...</div>
              {:else}
                <dl class="grid grid-cols-2 gap-x-4 gap-y-1">
                  ${allDetailFields.map((f) => `<div class="flex items-center justify-between gap-2"><dt class="text-slate-400">${f.name}</dt><dd class="text-slate-100">{formatFieldValue((detailRecord ?? row)[${JSON.stringify(f.name)}], ${JSON.stringify(f.typeName)})}</dd></div>`).join("\n                  ")}
                </dl>
              {/if}
            </div>
          {/if}` : ""}
          ${incomingRels.length > 0 ? `{#if expandedRowId === String(row.id)}
            <div data-testid="slice-related-list" class="rounded border border-slate-800 bg-slate-900/70 px-2.5 py-1.5 text-xs text-slate-300 space-y-1">
              {#if (relatedRows[String(row.id)] ?? []).length === 0}
                <div>No related items.</div>
              {:else}
                {#each (relatedRows[String(row.id)] ?? []) as item, idx (idx)}
                  <div>{item.label}</div>
                {/each}
              {/if}
            </div>
          {/if}` : ""}
        </li>
      {/each}
    </ul>
  {/if}
  ${hasDelete ? `{#if pendingDeleteRows.length > 0}
    <div role="dialog" aria-modal="true" data-testid="slice-confirm-dialog" class="rounded-lg border border-rose-500/40 bg-slate-950 p-3 text-xs text-slate-200 flex flex-wrap items-center justify-between gap-2">
      <span>Confirm deletion of {pendingDeleteRows.length} ${input.className} record(s)?</span>
      <div class="flex items-center gap-2">
        <button data-testid="slice-confirm-cancel" type="button" onclick={() => { pendingDeleteRows = []; }} class="rounded border border-slate-700 px-2.5 py-1 text-slate-300">Cancel</button>
        <button data-testid="slice-confirm-ok" type="button" onclick={() => void executeDeleteRows(pendingDeleteRows)} class="rounded bg-rose-500 px-2.5 py-1 font-medium text-white">Confirm Delete</button>
      </div>
    </div>
  {/if}` : ""}
  ${hasList ? `<div class="flex items-center justify-between text-xs text-slate-400">
    <button data-testid="slice-page-prev" type="button" disabled={pageOffset === 0} onclick={() => { pageOffset = Math.max(0, pageOffset - PAGE_SIZE); }} class="rounded border border-slate-700 px-2 py-1 text-slate-200 disabled:opacity-40">Prev</button>
    <span data-testid="slice-page-indicator">Page {Math.floor(pageOffset / PAGE_SIZE) + 1}</span>
    <button data-testid="slice-page-next" type="button" disabled={rows.length < PAGE_SIZE} onclick={() => { pageOffset += PAGE_SIZE; }} class="rounded border border-slate-700 px-2 py-1 text-slate-200 disabled:opacity-40">Next</button>
  </div>` : ""}
</div>
`,
  };
}
