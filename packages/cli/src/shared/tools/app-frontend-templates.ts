import { existsSync } from "node:fs";
import { join } from "node:path";

export const FRONTEND_FRAMEWORKS = ["react", "vue", "svelte", "none"] as const;
export type FrontendFramework = (typeof FRONTEND_FRAMEWORKS)[number];

export interface SliceUiFieldSpec {
  readonly name: string;
  readonly typeName: string;
  readonly optional?: boolean;
  readonly array?: boolean;
  readonly enumOptions?: readonly string[];
}

export interface SliceOutgoingRelationSpec {
  readonly fieldName: string;
  readonly columnName: string;
  readonly targetModel: string;
  readonly targetTable: string;
  readonly targetSchema: string;
  readonly targetColumn: string;
  readonly labelField: string;
}

export interface SliceIncomingRelationSpec {
  readonly childModel: string;
  readonly childTable: string;
  readonly childSchema: string;
  readonly fkColumn: string;
  readonly fkFieldName: string;
  readonly labelField: string;
}

export interface SliceUiScaffoldInput {
  readonly framework: Exclude<FrontendFramework, "none">;
  readonly slug: string;
  readonly controllerKey: string;
  readonly className: string;
  readonly modelName: string;
  readonly modelSchema?: string;
  readonly modelTable?: string;
  readonly ops: readonly string[];
  readonly createFields: readonly SliceUiFieldSpec[];
  readonly editableFields?: readonly SliceUiFieldSpec[];
  readonly displayFields?: readonly SliceUiFieldSpec[];
  readonly sortableFields?: readonly string[];
  readonly hasVersion: boolean;
  readonly idIsInt: boolean;
  readonly storageBucket?: string;
  readonly relations?: {
    readonly outgoing: readonly SliceOutgoingRelationSpec[];
    readonly incoming: readonly SliceIncomingRelationSpec[];
  };
}

export interface SliceRegistryEntryInput {
  readonly slug: string;
  readonly className: string;
  readonly title: string;
  readonly framework: Exclude<FrontendFramework, "none">;
}

/**
 * Registers `<ClassName>Panel` in `web/src/features/registry.ts` so generated
 * slice panels auto-mount into App.(tsx|vue|svelte) without fragile JSX/SFC AST edits.
 */
export function syncSliceFrontendRegistry(
  existingSource: string,
  entry: SliceRegistryEntryInput,
): string | null {
  if (existingSource.includes(`slug: ${JSON.stringify(entry.slug)}`)) {
    return null;
  }
  const extSuffix = entry.framework === "react" ? "" : `.${entry.framework}`;
  const supportsLazyLoad = existingSource.includes("readonly load?:");
  const importLine = entry.framework === "react"
    ? `import { ${entry.className}Panel } from "./${entry.slug}/${entry.className}Panel";`
    : `import ${entry.className}Panel from "./${entry.slug}/${entry.className}Panel${extSuffix}";`;
  const panelEntry = supportsLazyLoad
    ? (entry.framework === "react"
        ? `  { slug: ${JSON.stringify(entry.slug)}, title: ${JSON.stringify(entry.title)}, load: () => import("./${entry.slug}/${entry.className}Panel").then((m) => m.${entry.className}Panel) },`
        : `  { slug: ${JSON.stringify(entry.slug)}, title: ${JSON.stringify(entry.title)}, load: () => import("./${entry.slug}/${entry.className}Panel${extSuffix}").then((m) => m.default) },`)
    : `  { slug: ${JSON.stringify(entry.slug)}, title: ${JSON.stringify(entry.title)}, component: ${entry.className}Panel },`;

  let next = existingSource;
  if (!supportsLazyLoad && !next.includes(importLine)) {
    const marker = "export interface SlicePanelRegistration";
    const markerIdx = next.indexOf(marker);
    if (markerIdx >= 0) {
      next = `${next.slice(0, markerIdx)}${importLine}\n${next.slice(markerIdx)}`;
    } else {
      next = `${importLine}\n${next}`;
    }
  }
  const arrayClose = /\n\];/.exec(next);
  if (arrayClose && arrayClose.index !== undefined) {
    next = `${next.slice(0, arrayClose.index)}\n${panelEntry}${next.slice(arrayClose.index)}`;
  } else {
    const emptyArray = /=\s*\[\s*\];/.exec(next);
    if (!emptyArray || emptyArray.index === undefined) return null;
    next = `${next.slice(0, emptyArray.index)}= [\n${panelEntry}\n];${next.slice(emptyArray.index + emptyArray[0].length)}`;
  }
  return next === existingSource ? null : next;
}

const json = (value: unknown): string => `${JSON.stringify(value, null, 2)}\n`;

export const DESIGN_TOKENS_CSS = `:root {
  --sc-bg: #020617;
  --sc-surface: #0f172a;
  --sc-surface-elevated: #1e293b;
  --sc-border: #1e293b;
  --sc-text: #f8fafc;
  --sc-muted: #94a3b8;
  --sc-accent: #10b981;
  --sc-danger: #f43f5e;
  --sc-success: #10b981;
  --sc-warning: #f59e0b;
  --sc-radius: 0.75rem;
}
`;

export const UI_PRIMITIVES_SOURCE = `export function formatFieldValue(value: unknown, typeName: string): string {
  if (value === null || value === undefined || value === "") return "—";
  if (Array.isArray(value)) return value.map((v) => String(v)).join(", ");
  if (typeName === "Boolean") return Boolean(value) ? "Yes" : "No";
  if (typeName === "DateTime") {
    const iso = String(value);
    return iso.length >= 16 && iso.includes("T") ? iso.slice(0, 16).replace("T", " ") : iso;
  }
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

export function statusBadgeClass(raw: unknown): string {
  const normalized = String(raw ?? "").trim().toLowerCase();
  if (/^(approved|active|paid|completed|done|published|verified)$/.test(normalized)) {
    return "rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-300";
  }
  if (/^(draft|pending|open|queued|review|retrying)$/.test(normalized)) {
    return "rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-300";
  }
  if (/^(rejected|cancelled|canceled|revoked|failed|error|dead_letter)$/.test(normalized)) {
    return "rounded-full border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-300";
  }
  return "rounded-full border border-slate-700 bg-slate-800/70 px-2 py-0.5 text-[11px] font-medium text-slate-300";
}

export function toggleRowSelection(selected: readonly string[], id: string): string[] {
  return selected.includes(id) ? selected.filter((item) => item !== id) : [...selected, id];
}

export function toggleSelectAllRows(selected: readonly string[], visibleIds: readonly string[]): string[] {
  if (visibleIds.length === 0) return [];
  const allSelected = visibleIds.every((id) => selected.includes(id));
  return allSelected ? [] : [...visibleIds];
}

export function parseSliceHashRoute(
  hash: string,
  fallbackSlug: string,
): { readonly slug: string; readonly detailId: string | null } {
  const match = /^#\\/slice\\/([A-Za-z0-9_-]+)(?:\\/([^?#]+))?/.exec(hash);
  if (!match) return { slug: fallbackSlug, detailId: null };
  let detailId: string | null = null;
  if (match[2]) {
    try {
      detailId = decodeURIComponent(match[2]);
    } catch {
      detailId = match[2];
    }
  }
  return { slug: match[1] ?? fallbackSlug, detailId };
}

export function buildSliceHashRoute(slug: string, detailId?: string | null): string {
  return detailId ? \`#/slice/\${slug}/\${encodeURIComponent(detailId)}\` : \`#/slice/\${slug}\`;
}

export interface FieldValidationRule {
  readonly name: string;
  readonly label: string;
  readonly required?: boolean;
  readonly typeName: string;
}

export function validateFormValues(
  values: object,
  rules: readonly FieldValidationRule[],
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const rule of rules) {
    const val = Reflect.get(values, rule.name);
    if (rule.typeName === "Int" || rule.typeName === "Float") {
      if (val !== undefined && val !== "" && (typeof val !== "number" || !Number.isFinite(val))) {
        errors[rule.name] = \`\${rule.label} must be a valid number\`;
      }
      continue;
    }
    if (rule.required && rule.typeName !== "Boolean") {
      if (val === null || val === undefined || String(val).trim() === "") {
        errors[rule.name] = \`\${rule.label} is required\`;
      }
    }
  }
  return errors;
}

export function applyOptimisticRows<T extends { readonly id: unknown }>(
  serverRows: readonly T[],
  patches: {
    readonly updated?: Readonly<Record<string, Partial<T>>>;
    readonly deletedIds?: readonly string[];
  },
): T[] {
  const deletedSet = new Set(patches.deletedIds ?? []);
  const out: T[] = [];
  for (const row of serverRows) {
    const key = String(row.id);
    if (deletedSet.has(key)) continue;
    const patch = patches.updated?.[key];
    out.push(patch ? { ...row, ...patch } : row);
  }
  return out;
}

export interface UiCatalogEnumOptionLike {
  readonly value: string;
  readonly label: string;
  readonly badgeTone: "neutral" | "info" | "success" | "warning" | "danger";
}

export interface UiCatalogFieldLike {
  readonly name: string;
  readonly column?: string;
  readonly label: string;
  readonly widget?: string;
  readonly placeholder?: string;
  readonly required?: boolean;
  readonly hiddenInTable?: boolean;
  readonly readOnlyInForm?: boolean;
  readonly enumOptions?: readonly UiCatalogEnumOptionLike[];
  readonly transitions?: Readonly<Record<string, readonly string[]>>;
}

export interface UiCatalogResourceLike {
  readonly table: string;
  readonly label?: string;
  readonly fields: readonly UiCatalogFieldLike[];
}

export function resolveUiCatalogFields<TFallback extends { readonly name: string; readonly label: string }>(
  catalog: Readonly<Record<string, UiCatalogResourceLike>> | null | undefined,
  table: string,
  fallbackFields: readonly TFallback[],
  options: { readonly surface?: "table" | "form" } = {},
): Array<TFallback & Partial<UiCatalogFieldLike>> {
  const resource = catalog?.[table];
  if (!resource) return [...fallbackFields];
  const byName = new Map(resource.fields.map((f) => [f.name, f]));
  const merged: Array<TFallback & Partial<UiCatalogFieldLike>> = [];
  for (const base of fallbackFields) {
    const live = byName.get(base.name);
    if (options.surface === "table" && live?.hiddenInTable) {
      continue;
    }
    merged.push(live ? { ...base, ...live } : { ...base });
  }
  return merged;
}

export function resolveUiEnumBadgeClass(
  catalog: Readonly<Record<string, UiCatalogResourceLike>> | null | undefined,
  table: string,
  fieldName: string,
  rawValue: unknown,
): string {
  const str = String(rawValue ?? "");
  const field = catalog?.[table]?.fields.find((f) => f.name === fieldName || f.column === fieldName);
  const tone = field?.enumOptions?.find((opt) => opt.value === str)?.badgeTone;
  switch (tone) {
    case "success":
      return "rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-[11px] font-medium text-emerald-300";
    case "warning":
      return "rounded-full border border-amber-500/40 bg-amber-500/10 px-2 py-0.5 text-[11px] font-medium text-amber-300";
    case "danger":
      return "rounded-full border border-rose-500/40 bg-rose-500/10 px-2 py-0.5 text-[11px] font-medium text-rose-300";
    case "info":
      return "rounded-full border border-sky-500/40 bg-sky-500/10 px-2 py-0.5 text-[11px] font-medium text-sky-300";
    case "neutral":
      return "rounded-full border border-slate-700 bg-slate-800/70 px-2 py-0.5 text-[11px] font-medium text-slate-300";
    default:
      return statusBadgeClass(rawValue);
  }
}

export function resolveUiAllowedNextStates(
  catalog: Readonly<Record<string, UiCatalogResourceLike>> | null | undefined,
  table: string,
  fieldName: string,
  currentState: string | null | undefined,
): readonly string[] {
  const field = catalog?.[table]?.fields.find((f) => f.name === fieldName || f.column === fieldName);
  const allOptions = field?.enumOptions?.map((o) => o.value) ?? [];
  if (!field?.transitions || !currentState) {
    return allOptions;
  }
  const nextStates = field.transitions[currentState] ?? [];
  const unique = new Set<string>([currentState, ...nextStates]);
  return [...unique];
}
`;

export function resolveFrontendFramework(
  raw?: string,
  fallback: FrontendFramework = "react",
): FrontendFramework {
  if (raw === undefined || raw.trim() === "") return fallback;
  const normalized = raw.trim().toLowerCase();
  if ((FRONTEND_FRAMEWORKS as readonly string[]).includes(normalized)) {
    return normalized as FrontendFramework;
  }
  throw new Error(
    `Unknown frontend framework ${JSON.stringify(raw)}; expected one of: ${FRONTEND_FRAMEWORKS.join(", ")}`,
  );
}

export function detectProjectFrontendFramework(root: string): FrontendFramework {
  if (existsSync(join(root, "web", "src", "App.vue")) || existsSync(join(root, "src", "App.vue"))) {
    return "vue";
  }
  if (existsSync(join(root, "web", "src", "App.svelte")) || existsSync(join(root, "src", "App.svelte"))) {
    return "svelte";
  }
  if (existsSync(join(root, "web", "src", "App.tsx")) || existsSync(join(root, "src", "App.tsx"))) {
    return "react";
  }
  return "none";
}


export interface SliceUiDisplayGroup {
  readonly formFields: readonly SliceUiFieldSpec[];
  readonly firstLabelField: string;
  readonly sourceDisplayFields: readonly SliceUiFieldSpec[];
  readonly secondaryDisplayFields: readonly SliceUiFieldSpec[];
  readonly allDetailFields: readonly SliceUiFieldSpec[];
}

export function resolveSliceUiDisplayGroup(input: SliceUiScaffoldInput): SliceUiDisplayGroup {
  const outgoingRels = input.relations?.outgoing ?? [];
  const outgoingByField = new Map(outgoingRels.map((rel) => [rel.fieldName, rel]));
  const formFields = input.createFields.filter((f) => f.name !== "id");
  const nonFkFormFields = formFields.filter((f) => !outgoingByField.has(f.name));
  const firstLabelField =
    nonFkFormFields.find((f) => f.typeName === "String" && /^(title|name|label|subject|summary|sku)$/i.test(f.name))?.name
    ?? nonFkFormFields.find((f) => f.typeName === "String" && !f.optional)?.name
    ?? nonFkFormFields.find((f) => f.typeName === "String")?.name
    ?? formFields.find((f) => f.typeName === "String")?.name
    ?? formFields[0]?.name
    ?? "title";
  const sourceDisplayFields = input.displayFields && input.displayFields.length > 0
    ? input.displayFields
    : formFields;
  const secondaryDisplayFields = sourceDisplayFields
    .filter((f) => f.name !== firstLabelField && f.name !== "state" && f.name !== "status" && f.name !== "id")
    .slice(0, 3);
  const allDetailFields: readonly SliceUiFieldSpec[] = [
    { name: "id", typeName: input.idIsInt ? "Int" : "String" },
    ...sourceDisplayFields.filter((f) => f.name !== "id"),
  ];
  return {
    formFields,
    firstLabelField,
    sourceDisplayFields,
    secondaryDisplayFields,
    allDetailFields,
  };
}

export function buildSliceUiTestFile(input: SliceUiScaffoldInput): { path: string; content: string } {
  const ext = input.framework === "react" ? "tsx" : input.framework;
  const panelFile = `${input.className}Panel.${ext}`;
  const path = `web/src/features/${input.slug}/${input.className}Panel.test.ts`;
  const hasList = input.ops.includes("list");
  const hasDetail = input.ops.includes("detail");
  const hasCreate = input.ops.includes("create");
  const hasUpdate = input.ops.includes("update");
  const hasDelete = input.ops.includes("delete");
  const hasApprove = input.ops.includes("approve");
  const defaultSortField = (input.sortableFields && input.sortableFields[0]) ? input.sortableFields[0] : "id";
  const { secondaryDisplayFields } = resolveSliceUiDisplayGroup(input);
  const hasSecondaryMeta = secondaryDisplayFields.length > 0;

  const content = `import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";

describe(${JSON.stringify(`${input.className}Panel`)}, () => {
  const panelSource = readFileSync(resolve(import.meta.dir, ${JSON.stringify(panelFile)}), "utf8");

  test("declares expected UI testids and query/mutation bindings", () => {
    expect(panelSource).toContain('data-testid="slice-panel"');
    expect(panelSource).toContain("ui-primitives");
    expect(panelSource).toContain("formatFieldValue");
    expect(panelSource).toContain("statusBadgeClass");
    expect(panelSource).toContain('data-testid="slice-view-list"');
    expect(panelSource).toContain('data-testid="slice-view-table"');
    expect(panelSource).toContain('data-testid="slice-empty-state"');
${hasList ? `    expect(panelSource).toContain("applyOptimisticRows");` : ""}
${hasSecondaryMeta ? `    expect(panelSource).toContain('data-testid="slice-row-meta"');` : ""}
${hasDetail ? `    expect(panelSource).toContain('data-testid="slice-detail-btn"');
    expect(panelSource).toContain('data-testid="slice-detail-drawer"');
    expect(panelSource).toContain("buildSliceHashRoute");
    expect(panelSource).toContain("parseSliceHashRoute");` : ""}
${hasList ? `    expect(panelSource).toContain('data-testid="slice-select-all"');
    expect(panelSource).toContain('data-testid="slice-search-input"');
    expect(panelSource).toContain('data-testid="slice-sort-by"');
    expect(panelSource).toContain('data-testid="slice-sort-dir"');
    expect(panelSource).toContain('data-testid="slice-page-prev"');
    expect(panelSource).toContain('data-testid="slice-page-indicator"');
    expect(panelSource).toContain('data-testid="slice-page-next"');
    expect(panelSource).toContain(".query.queryOptions");` : ""}
${hasCreate ? `    expect(panelSource).toContain('data-testid="slice-create-form"');
    expect(panelSource).toContain('data-testid="slice-create-submit"');
    expect(panelSource).toContain("validateFormValues");` : ""}
${hasUpdate ? `    expect(panelSource).toContain('data-testid="slice-edit-form"');
    expect(panelSource).toContain('data-testid="slice-save-btn"');` : ""}
${hasDelete ? `    expect(panelSource).toContain('data-testid="slice-delete-btn"');
    expect(panelSource).toContain('data-testid="slice-confirm-dialog"');
    expect(panelSource).toContain('data-testid="slice-confirm-ok"');` : ""}
${hasApprove ? `    expect(panelSource).toContain('data-testid="slice-approve-btn"');` : ""}
  });
${hasList || hasDetail ? `
  test("wires generated /query and /:id routes when compiled client exists", async () => {
    const clientPath = resolve(import.meta.dir, "../../../generated/client.ts");
    if (!existsSync(clientPath)) return;
    const clientMod: unknown = await import(clientPath);
    const createClient = Reflect.get(clientMod as object, "createApiClient") as
      | ((opts: { baseUrl: string; fetch: typeof fetch }) => Record<string, unknown>)
      | undefined;
    expect(typeof createClient).toBe("function");
    const seenUrls: string[] = [];
    const client = createClient!({
      baseUrl: "http://127.0.0.1:3000/api",
      fetch: (async (url: string | URL | Request) => {
        const u = typeof url === "string" ? url : url instanceof URL ? url.toString() : url.url;
        seenUrls.push(u);
        const body = u.includes("/query") ? "[]" : "null";
        return new Response(body, { status: 200, headers: { "content-type": "application/json" } });
      }) as typeof fetch,
    });
    const controller = client[${JSON.stringify(input.controllerKey)}] as
      | {
          query?: (args: { query?: Record<string, string> }) => Promise<unknown>;
          detail?: (args: { params: { id: string } }) => Promise<unknown>;
        }
      | undefined;
${hasList ? `    expect(typeof controller?.query).toBe("function");
    await controller!.query!({
      query: { q: "Beta", sortBy: ${JSON.stringify(defaultSortField)}, sortDir: "desc", limit: "20", offset: "20" },
    });
    expect(seenUrls[0]).toContain(${JSON.stringify(`/api/${input.slug}/query`)});
    expect(seenUrls[0]).toContain("q=Beta");
    expect(seenUrls[0]).toContain("sortDir=desc");
    expect(seenUrls[0]).toContain("limit=20");
    expect(seenUrls[0]).toContain("offset=20");` : ""}
${hasDetail ? `    expect(typeof controller?.detail).toBe("function");
    await controller!.detail!({ params: { id: "1" } });
    expect(seenUrls.some((u) => u.endsWith(${JSON.stringify(`/api/${input.slug}/1`)}))).toBe(true);` : ""}
  });` : ""}
});
`;
  return { path, content };
}

export { PREVIEW_TELEMETRY_SOURCE, BROWSER_SUPABASE_CLIENT_SOURCE, webDirectoryFiles } from "./app-frontend-web-scaffold";
export { buildSliceUiFile } from "./app-frontend-slice-ui";
