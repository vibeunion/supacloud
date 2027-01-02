import type { Readable } from "svelte/store";

// ============================================================================
// Structural Contracts Aligned Byte-for-Byte with @supacloud/compiler Codegen
// ============================================================================

export interface VibecodingRealtimeTableBinding {
  readonly model: string;
  readonly schema: string;
  readonly table: string;
  readonly primaryKeyColumns: readonly string[];
  readonly channelPattern: string | null;
  readonly invalidationTopic?: string;
  readonly invalidateTags: readonly string[];
}

export interface VibecodingRealtimeEventPayload {
  readonly schema: string;
  readonly table: string;
  readonly eventType: "INSERT" | "UPDATE" | "DELETE";
  readonly newRow?: Readonly<Record<string, unknown>> | null;
  readonly oldRow?: Readonly<Record<string, unknown>> | null;
}

export interface VibecodingDevPersonaSpec {
  readonly key: string;
  readonly label: string;
  readonly role: "anon" | "authenticated";
  readonly email: string | null;
  readonly tenantId: string | null;
  readonly userId: string | null;
  readonly claims: Readonly<Record<string, string>>;
}

export type VibecodingOfficeCellDataType =
  | "string"
  | "number"
  | "boolean"
  | "datetime"
  | "enum"
  | "json";

export interface VibecodingOfficeColumnSpec {
  readonly fieldName: string;
  readonly columnName: string;
  readonly header: string;
  readonly dataType: VibecodingOfficeCellDataType;
  readonly required: boolean;
  readonly exportable: boolean;
  readonly piiRedacted: boolean;
  readonly enumValues?: readonly string[];
}

export interface VibecodingOfficeSheetSpec {
  readonly modelName: string;
  readonly table: string;
  readonly sheetName: string;
  readonly columns: readonly VibecodingOfficeColumnSpec[];
  readonly docxTemplateTokens: readonly string[];
}

export interface VibecodingOfficeRowIssue {
  readonly rowIndex: number;
  readonly fieldName: string;
  readonly message: string;
}

export interface VibecodingUiEnumOption {
  readonly value: string;
  readonly label: string;
  readonly badgeTone: "neutral" | "info" | "success" | "warning" | "danger";
}

export interface VibecodingUiRelationLookup {
  readonly targetModel: string;
  readonly targetTable: string;
  readonly valueColumn: string;
  readonly displayColumn: string;
}

export interface VibecodingUiFieldSpec {
  readonly name: string;
  readonly column: string;
  readonly label: string;
  readonly widget: string;
  readonly placeholder?: string;
  readonly required: boolean;
  readonly primaryKey: boolean;
  readonly hiddenInTable: boolean;
  readonly readOnlyInForm: boolean;
  readonly enumOptions?: readonly VibecodingUiEnumOption[];
  readonly relationLookup?: VibecodingUiRelationLookup;
  readonly transitions?: Readonly<Record<string, readonly string[]>>;
}

export interface VibecodingUiCapabilities {
  readonly canRead: boolean;
  readonly canCreate: boolean;
  readonly canUpdate: boolean;
  readonly canDelete: boolean;
  readonly allowAnonRead: boolean;
}

export interface VibecodingUiResourceSpec {
  readonly model: string;
  readonly schema: string;
  readonly table: string;
  readonly label: string;
  readonly primaryKeyColumns: readonly string[];
  readonly capabilities: VibecodingUiCapabilities;
  readonly fields: readonly VibecodingUiFieldSpec[];
}

// ============================================================================
// Minimal Zero-Dependency Svelte Readable Helper
// ============================================================================

interface InternalSignal<T> extends Readable<T> {
  get(): T;
  set(next: T): void;
}

function createSignal<T>(initial: T): InternalSignal<T> {
  let current = initial;
  const subscribers = new Set<(value: T) => void>();
  return {
    get(): T {
      return current;
    },
    set(next: T): void {
      current = next;
      for (const listener of [...subscribers]) {
        listener(current);
      }
    },
    subscribe(run: (value: T) => void): () => void {
      subscribers.add(run);
      run(current);
      return () => {
        subscribers.delete(run);
      };
    },
  };
}

// ============================================================================
// 1. Realtime + CacheTag Reactive Invalidation & Row Patching Store
// ============================================================================

export interface VibecodingRealtimeState {
  readonly eventCount: number;
  readonly lastInvalidatedTags: readonly string[];
  readonly tagVersions: Readonly<Record<string, number>>;
}

export interface CreateVibecodingRealtimeStoreOptions {
  readonly bindings: Readonly<Record<string, VibecodingRealtimeTableBinding>>;
  readonly commandInvalidations?: Readonly<Record<string, readonly string[]>>;
  readonly onInvalidateTags?: (tags: readonly string[]) => void | Promise<void>;
}

export interface VibecodingRealtimeStore extends Readable<VibecodingRealtimeState> {
  getSnapshot(): VibecodingRealtimeState;
  resolveBinding(schemaOrQualified: string, table?: string): VibecodingRealtimeTableBinding | null;
  extractPrimaryKey(
    binding: VibecodingRealtimeTableBinding,
    row: Readonly<Record<string, unknown>> | null | undefined,
  ): string | null;
  dispatchRealtimeEvent(event: VibecodingRealtimeEventPayload): readonly string[];
  dispatchCommandConfirmed(commandName: string, extraTags?: readonly string[]): readonly string[];
  patchRows<TRow extends Readonly<Record<string, unknown>>>(
    qualifiedTable: string,
    rows: readonly TRow[],
    event: VibecodingRealtimeEventPayload,
  ): readonly TRow[];
}

export function createVibecodingRealtimeStore(
  options: CreateVibecodingRealtimeStoreOptions,
): VibecodingRealtimeStore {
  const signal = createSignal<VibecodingRealtimeState>({
    eventCount: 0,
    lastInvalidatedTags: [],
    tagVersions: {},
  });

  const resolveBinding = (
    schemaOrQualified: string,
    table?: string,
  ): VibecodingRealtimeTableBinding | null => {
    const qualified = table ? `${schemaOrQualified}.${table}` : schemaOrQualified;
    const direct = options.bindings[qualified];
    if (direct) return direct;
    if (!qualified.includes(".")) {
      return options.bindings[`public.${qualified}`] ?? null;
    }
    return null;
  };

  const extractPrimaryKey = (
    binding: VibecodingRealtimeTableBinding,
    row: Readonly<Record<string, unknown>> | null | undefined,
  ): string | null => {
    if (!row) return null;
    const parts: string[] = [];
    for (const col of binding.primaryKeyColumns) {
      const camelKey = col.replace(/_([a-z])/g, (_m, c: string) => c.toUpperCase());
      const value = row[col] ?? row[camelKey];
      if (value === undefined || value === null) return null;
      parts.push(String(value));
    }
    return parts.join("::");
  };

  const bumpTags = (rawTags: readonly string[]): readonly string[] => {
    const unique = [...new Set(rawTags.filter((t) => t.length > 0))];
    if (unique.length === 0) return [];
    const prev = signal.get();
    const nextVersions: Record<string, number> = { ...prev.tagVersions };
    for (const tag of unique) {
      nextVersions[tag] = (nextVersions[tag] ?? 0) + 1;
    }
    signal.set({
      eventCount: prev.eventCount + 1,
      lastInvalidatedTags: unique,
      tagVersions: nextVersions,
    });
    if (options.onInvalidateTags) {
      void options.onInvalidateTags(unique);
    }
    return unique;
  };

  return {
    subscribe: signal.subscribe,
    getSnapshot: signal.get,
    resolveBinding,
    extractPrimaryKey,
    dispatchRealtimeEvent(event: VibecodingRealtimeEventPayload): readonly string[] {
      const binding = resolveBinding(event.schema, event.table);
      if (!binding) return [];
      const rowKey = extractPrimaryKey(binding, event.newRow ?? event.oldRow);
      const tags = rowKey
        ? [...binding.invalidateTags, `${binding.table}:${rowKey}`]
        : [...binding.invalidateTags];
      return bumpTags(tags);
    },
    dispatchCommandConfirmed(commandName: string, extraTags?: readonly string[]): readonly string[] {
      const mapped = options.commandInvalidations?.[commandName] ?? [];
      return bumpTags([...mapped, ...(extraTags ?? [])]);
    },
    patchRows<TRow extends Readonly<Record<string, unknown>>>(
      qualifiedTable: string,
      rows: readonly TRow[],
      event: VibecodingRealtimeEventPayload,
    ): readonly TRow[] {
      const binding = resolveBinding(qualifiedTable);
      if (!binding) return rows;
      const eventBinding = resolveBinding(event.schema, event.table);
      if (!eventBinding || eventBinding.table !== binding.table || eventBinding.schema !== binding.schema) {
        return rows;
      }

      if (event.eventType === "DELETE") {
        const targetPk = extractPrimaryKey(binding, event.oldRow ?? event.newRow);
        if (!targetPk) return rows;
        return rows.filter((row) => extractPrimaryKey(binding, row) !== targetPk);
      }

      if (!event.newRow) return rows;
      const incomingPk = extractPrimaryKey(binding, event.newRow);
      if (!incomingPk) return rows;

      if (event.eventType === "INSERT") {
        const existingIdx = rows.findIndex((row) => extractPrimaryKey(binding, row) === incomingPk);
        if (existingIdx >= 0) {
          return rows.map((row, idx) =>
            idx === existingIdx ? ({ ...row, ...event.newRow } as TRow) : row,
          );
        }
        return [event.newRow as TRow, ...rows];
      }

      // UPDATE
      let matched = false;
      const updated = rows.map((row) => {
        if (extractPrimaryKey(binding, row) === incomingPk) {
          matched = true;
          return { ...row, ...event.newRow } as TRow;
        }
        return row;
      });
      return matched ? updated : rows;
    },
  };
}

// ============================================================================
// 2. Local Dev Persona Switcher Store (Plugs Directly into createSvelteCommandScope)
// ============================================================================

export interface DevPersonaStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface VibecodingDevPersonaState {
  readonly enabled: boolean;
  readonly activePersona: VibecodingDevPersonaSpec | null;
  readonly personas: readonly VibecodingDevPersonaSpec[];
  readonly scopeTargetKey: string;
}

export interface CreateDevPersonaStoreOptions {
  readonly personas: readonly VibecodingDevPersonaSpec[];
  readonly initialPersonaKey?: string;
  readonly isProduction?: boolean;
  readonly allowInProduction?: boolean;
  readonly storage?: DevPersonaStorageLike;
  readonly storageKey?: string;
}

export interface VibecodingDevPersonaStore extends Readable<VibecodingDevPersonaState> {
  /** Reactive target string suitable for `createSvelteCommandScope({ target: store.scopeTarget })`. */
  readonly scopeTarget: Readable<string>;
  getSnapshot(): VibecodingDevPersonaState;
  selectPersona(personaKey: string | null): VibecodingDevPersonaSpec | null;
  getAuthHeaders(): Readonly<Record<string, string>>;
}

function formatPersonaScopeTarget(persona: VibecodingDevPersonaSpec | null): string {
  if (!persona) return "default:authenticated";
  return `${persona.role}:${persona.tenantId ?? "no-tenant"}:${persona.userId ?? "anon"}:${persona.key}`;
}

export function createDevPersonaStore(
  options: CreateDevPersonaStoreOptions,
): VibecodingDevPersonaStore {
  const enabled = !(options.isProduction === true && options.allowInProduction !== true);
  const storageKey = options.storageKey ?? "supacloud.dev_persona";

  const findByKey = (key: string | null | undefined): VibecodingDevPersonaSpec | null => {
    if (!enabled || !key) return null;
    return options.personas.find((p) => p.key === key) ?? null;
  };

  const persistedKey = enabled ? options.storage?.getItem(storageKey) : null;
  const initialActive = findByKey(persistedKey ?? options.initialPersonaKey);

  const signal = createSignal<VibecodingDevPersonaState>({
    enabled,
    activePersona: initialActive,
    personas: enabled ? options.personas : [],
    scopeTargetKey: formatPersonaScopeTarget(initialActive),
  });

  const scopeTargetSignal = createSignal<string>(formatPersonaScopeTarget(initialActive));

  return {
    subscribe: signal.subscribe,
    scopeTarget: { subscribe: scopeTargetSignal.subscribe },
    getSnapshot: signal.get,
    selectPersona(personaKey: string | null): VibecodingDevPersonaSpec | null {
      if (!enabled) {
        throw new Error("Dev personas are disabled in production environments");
      }
      const next = findByKey(personaKey);
      if (personaKey !== null && !next) {
        throw new Error(`Unknown dev persona key: ${personaKey}`);
      }
      if (next) {
        options.storage?.setItem(storageKey, next.key);
      } else {
        options.storage?.removeItem(storageKey);
      }
      const targetKey = formatPersonaScopeTarget(next);
      signal.set({
        enabled,
        activePersona: next,
        personas: options.personas,
        scopeTargetKey: targetKey,
      });
      scopeTargetSignal.set(targetKey);
      return next;
    },
    getAuthHeaders(): Readonly<Record<string, string>> {
      const current = signal.get();
      if (!current.enabled || !current.activePersona) return {};
      const p = current.activePersona;
      const headers: Record<string, string> = {
        "x-supacloud-dev-persona": p.key,
        "x-supacloud-dev-role": p.role,
        "x-supacloud-dev-claims": JSON.stringify(p.claims),
      };
      if (p.tenantId) headers["x-supacloud-dev-tenant-id"] = p.tenantId;
      if (p.userId) headers["x-supacloud-dev-user-id"] = p.userId;
      return headers;
    },
  };
}

// ============================================================================
// 3. Reactive Bilingual i18n Store (`zh-CN` / `en-US`)
// ============================================================================

export interface VibecodingI18nSnapshot<TLocale extends string = "zh-CN" | "en-US"> {
  readonly locale: TLocale;
  readonly availableLocales: readonly TLocale[];
  t(
    key: string,
    params?: Readonly<Record<string, string | number>>,
    fallback?: string,
  ): string;
  modelLabel(modelName: string, fallback?: string): string;
  fieldLabel(modelName: string, fieldName: string, fallback?: string): string;
  enumLabel(enumName: string, value: string, fallback?: string): string;
}

export interface VibecodingI18nStore<TLocale extends string = "zh-CN" | "en-US">
  extends Readable<VibecodingI18nSnapshot<TLocale>> {
  getLocale(): TLocale;
  setLocale(locale: TLocale): void;
  t(
    key: string,
    params?: Readonly<Record<string, string | number>>,
    fallback?: string,
  ): string;
  modelLabel(modelName: string, fallback?: string): string;
  fieldLabel(modelName: string, fieldName: string, fallback?: string): string;
  enumLabel(enumName: string, value: string, fallback?: string): string;
}

function interpolateTemplate(
  template: string,
  params?: Readonly<Record<string, string | number>>,
): string {
  if (!params) return template;
  return template.replace(/\{([A-Za-z0-9_.-]+)\}/g, (full, token: string) => {
    const val = params[token];
    return val === undefined ? full : String(val);
  });
}

export function createVibecodingI18nStore<TLocale extends string = "zh-CN" | "en-US">(
  catalog: Readonly<Record<TLocale, Readonly<Record<string, string>>>>,
  initialLocale: TLocale,
  fallbackLocale?: TLocale,
): VibecodingI18nStore<TLocale> {
  const availableLocales = Object.keys(catalog) as TLocale[];
  const defaultFallback = fallbackLocale ?? availableLocales[0] ?? initialLocale;

  const buildSnapshot = (locale: TLocale): VibecodingI18nSnapshot<TLocale> => {
    const activeDict = catalog[locale] ?? {};
    const fallbackDict = catalog[defaultFallback] ?? {};
    const t = (
      key: string,
      params?: Readonly<Record<string, string | number>>,
      fallback?: string,
    ): string => {
      const raw = activeDict[key] ?? fallbackDict[key] ?? fallback ?? key;
      return interpolateTemplate(raw, params);
    };
    return {
      locale,
      availableLocales,
      t,
      modelLabel(modelName: string, fallback?: string): string {
        return t(`model.${modelName}.label`, undefined, fallback ?? modelName);
      },
      fieldLabel(modelName: string, fieldName: string, fallback?: string): string {
        return t(`model.${modelName}.field.${fieldName}`, undefined, fallback ?? fieldName);
      },
      enumLabel(enumName: string, value: string, fallback?: string): string {
        return t(`enum.${enumName}.${value}`, undefined, fallback ?? value);
      },
    };
  };

  const signal = createSignal<VibecodingI18nSnapshot<TLocale>>(buildSnapshot(initialLocale));

  return {
    subscribe: signal.subscribe,
    getLocale(): TLocale {
      return signal.get().locale;
    },
    setLocale(locale: TLocale): void {
      if (!(locale in catalog)) {
        throw new Error(`Unsupported locale: ${locale}`);
      }
      signal.set(buildSnapshot(locale));
    },
    t(key, params, fallback) {
      return signal.get().t(key, params, fallback);
    },
    modelLabel(modelName, fallback) {
      return signal.get().modelLabel(modelName, fallback);
    },
    fieldLabel(modelName, fieldName, fallback) {
      return signal.get().fieldLabel(modelName, fieldName, fallback);
    },
    enumLabel(enumName, value, fallback) {
      return signal.get().enumLabel(enumName, value, fallback);
    },
  };
}

// ============================================================================
// 4. PII-Safe Office Tabular Import/Export & UI Catalog Form/Table Resolvers
// ============================================================================

export interface OfficeCsvExportOptions {
  readonly delimiter?: "," | "\t";
  /** Prepends UTF-8 BOM (`\uFEFF`) so Excel renders `zh-CN` headers/cells cleanly. Default: `true`. */
  readonly includeUtf8Bom?: boolean;
  /** Neutralizes leading `=`, `+`, `-`, `@` formula injection triggers in string cells. Default: `true`. */
  readonly neutralizeFormulaInjection?: boolean;
  readonly localizeHeader?: (modelName: string, fieldName: string, defaultHeader: string) => string;
}

export interface OfficeCsvImportResult {
  readonly validRows: ReadonlyArray<Record<string, unknown>>;
  readonly issues: readonly VibecodingOfficeRowIssue[];
}

export interface VibecodingOfficeTabularAdapter {
  exportCsv(
    table: string,
    rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
    options?: OfficeCsvExportOptions,
  ): string;
  parseAndValidateCsv(
    table: string,
    csvText: string,
    options?: {
      readonly delimiter?: "," | "\t";
      readonly localizeHeader?: (modelName: string, fieldName: string, defaultHeader: string) => string;
    },
  ): OfficeCsvImportResult;
  buildDocxPlaceholderMap(
    table: string,
    row: Readonly<Record<string, unknown>>,
  ): Readonly<Record<string, string>>;
}

const FORMULA_TRIGGER_RE = /^[=+\-@]/;

function formatCsvCell(
  value: unknown,
  delimiter: "," | "\t",
  neutralizeFormula: boolean,
): string {
  if (value === null || value === undefined) return "";
  let text = typeof value === "object" ? JSON.stringify(value) : String(value);
  if (neutralizeFormula && typeof value === "string" && FORMULA_TRIGGER_RE.test(text)) {
    text = `'${text}`;
  }
  if (text.includes('"') || text.includes("\n") || text.includes("\r") || text.includes(delimiter)) {
    return `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

function parseDelimitedGrid(input: string, delimiter: "," | "\t"): string[][] {
  const cleaned = input.startsWith("\uFEFF") ? input.slice(1) : input;
  const rows: string[][] = [];
  let currentRow: string[] = [];
  let cell = "";
  let inQuotes = false;

  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (cleaned[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      currentRow.push(cell);
      cell = "";
    } else if (ch === "\r") {
      if (cleaned[i + 1] === "\n") i += 1;
      currentRow.push(cell);
      rows.push(currentRow);
      currentRow = [];
      cell = "";
    } else if (ch === "\n") {
      currentRow.push(cell);
      rows.push(currentRow);
      currentRow = [];
      cell = "";
    } else {
      cell += ch;
    }
  }

  if (inQuotes) {
    throw new Error("Malformed CSV input: unterminated quoted cell");
  }
  if (cell.length > 0 || currentRow.length > 0) {
    currentRow.push(cell);
    rows.push(currentRow);
  }
  return rows.filter((r) => !(r.length === 1 && r[0]?.trim() === ""));
}

export function createOfficeTabularAdapter(
  contracts: Readonly<Record<string, VibecodingOfficeSheetSpec>>,
): VibecodingOfficeTabularAdapter {
  const requireContract = (table: string): VibecodingOfficeSheetSpec => {
    const spec = contracts[table];
    if (!spec) {
      throw new Error(`Unknown office sheet contract for table: ${table}`);
    }
    return spec;
  };

  return {
    exportCsv(table, rows, options) {
      const spec = requireContract(table);
      const delimiter = options?.delimiter ?? ",";
      const includeBom = options?.includeUtf8Bom !== false;
      const neutralize = options?.neutralizeFormulaInjection !== false;
      // Strictly exclude PII-redacted and non-exportable columns
      const safeCols = spec.columns.filter((col) => col.exportable && !col.piiRedacted);
      const headers = safeCols.map((col) => {
        const label = options?.localizeHeader
          ? options.localizeHeader(spec.modelName, col.fieldName, col.header)
          : col.header;
        return formatCsvCell(label, delimiter, false);
      });
      const lines: string[] = [headers.join(delimiter)];
      for (const row of rows) {
        const cells = safeCols.map((col) => {
          const raw = row[col.fieldName] ?? row[col.columnName] ?? null;
          return formatCsvCell(raw, delimiter, neutralize);
        });
        lines.push(cells.join(delimiter));
      }
      return `${includeBom ? "\uFEFF" : ""}${lines.join("\r\n")}\r\n`;
    },

    parseAndValidateCsv(table, csvText, options) {
      const spec = contracts[table];
      if (!spec) {
        return {
          validRows: [],
          issues: [{ rowIndex: 0, fieldName: "_table", message: `Unknown office sheet table: ${table}` }],
        };
      }
      const delimiter = options?.delimiter ?? ",";
      const grid = parseDelimitedGrid(csvText, delimiter);
      if (grid.length === 0) {
        return { validRows: [], issues: [] };
      }

      const headerRow = grid[0]!.map((h) => h.trim());
      const colByHeader = new Map<string, VibecodingOfficeColumnSpec>();
      for (const col of spec.columns) {
        colByHeader.set(col.fieldName.toLowerCase(), col);
        colByHeader.set(col.columnName.toLowerCase(), col);
        colByHeader.set(col.header.toLowerCase(), col);
        if (options?.localizeHeader) {
          const localized = options.localizeHeader(spec.modelName, col.fieldName, col.header);
          colByHeader.set(localized.trim().toLowerCase(), col);
        }
      }

      const mappedColumns: Array<VibecodingOfficeColumnSpec | null> = headerRow.map(
        (h) => colByHeader.get(h.toLowerCase()) ?? null,
      );

      const validRows: Array<Record<string, unknown>> = [];
      const issues: VibecodingOfficeRowIssue[] = [];

      for (let rIdx = 1; rIdx < grid.length; rIdx += 1) {
        const rawCells = grid[rIdx]!;
        const rowIndex = rIdx - 1;
        const rowObj: Record<string, string> = {};
        for (let cIdx = 0; cIdx < mappedColumns.length; cIdx += 1) {
          const colSpec = mappedColumns[cIdx];
          if (colSpec) {
            rowObj[colSpec.fieldName] = (rawCells[cIdx] ?? "").trim();
          }
        }

        const parsed: Record<string, unknown> = {};
        let rowOk = true;

        for (const col of spec.columns) {
          const rawVal = rowObj[col.fieldName];
          if (rawVal === undefined || rawVal === "") {
            if (col.required) {
              issues.push({
                rowIndex,
                fieldName: col.fieldName,
                message: `${col.header} is required`,
              });
              rowOk = false;
            }
            continue;
          }

          if (col.dataType === "number") {
            const num = Number(rawVal);
            if (!Number.isFinite(num)) {
              issues.push({
                rowIndex,
                fieldName: col.fieldName,
                message: `${col.header} must be a finite number`,
              });
              rowOk = false;
              continue;
            }
            parsed[col.fieldName] = num;
          } else if (col.dataType === "boolean") {
            const lower = rawVal.toLowerCase();
            if (lower !== "true" && lower !== "false" && lower !== "1" && lower !== "0") {
              issues.push({
                rowIndex,
                fieldName: col.fieldName,
                message: `${col.header} must be a boolean (true/false/1/0)`,
              });
              rowOk = false;
              continue;
            }
            parsed[col.fieldName] = lower === "true" || lower === "1";
          } else if (col.dataType === "enum" && col.enumValues) {
            if (!col.enumValues.includes(rawVal)) {
              issues.push({
                rowIndex,
                fieldName: col.fieldName,
                message: `${col.header} must be one of: ${col.enumValues.join(", ")}`,
              });
              rowOk = false;
              continue;
            }
            parsed[col.fieldName] = rawVal;
          } else if (col.dataType === "datetime") {
            const ts = Date.parse(rawVal);
            if (Number.isNaN(ts)) {
              issues.push({
                rowIndex,
                fieldName: col.fieldName,
                message: `${col.header} must be a valid ISO-8601 datetime`,
              });
              rowOk = false;
              continue;
            }
            parsed[col.fieldName] = new Date(ts).toISOString();
          } else if (col.dataType === "json") {
            try {
              parsed[col.fieldName] = JSON.parse(rawVal) as unknown;
            } catch {
              issues.push({
                rowIndex,
                fieldName: col.fieldName,
                message: `${col.header} must be valid JSON`,
              });
              rowOk = false;
            }
          } else {
            parsed[col.fieldName] = rawVal;
          }
        }

        if (rowOk) {
          validRows.push(parsed);
        }
      }

      return { validRows, issues };
    },

    buildDocxPlaceholderMap(table, row) {
      const spec = requireContract(table);
      const allowedTokens = new Set(spec.docxTemplateTokens);
      const result: Record<string, string> = {};
      for (const col of spec.columns) {
        if (!col.exportable || col.piiRedacted) continue;
        const token = `{{${col.fieldName}}}`;
        if (!allowedTokens.has(token)) continue;
        const val = row[col.fieldName] ?? row[col.columnName];
        result[token] = val === null || val === undefined ? "" : String(val);
      }
      return result;
    },
  };
}

export interface ResolvedUiTableColumn {
  readonly name: string;
  readonly column: string;
  readonly label: string;
  readonly widget: string;
  readonly enumOptions?: readonly VibecodingUiEnumOption[];
}

export interface ResolvedUiFormField {
  readonly name: string;
  readonly column: string;
  readonly label: string;
  readonly widget: string;
  readonly required: boolean;
  readonly readOnly: boolean;
  readonly placeholder?: string;
  readonly enumOptions?: readonly VibecodingUiEnumOption[];
  readonly relationLookup?: VibecodingUiRelationLookup;
}

/**
 * Resolves visible table columns from `GENERATED_UI_CATALOG[table]` with optional bilingual labels.
 */
export function resolveUiTableColumns(
  resource: VibecodingUiResourceSpec,
  i18n?: Pick<VibecodingI18nSnapshot<string>, "fieldLabel" | "enumLabel">,
): readonly ResolvedUiTableColumn[] {
  return resource.fields
    .filter((f) => !f.hiddenInTable)
    .map((f): ResolvedUiTableColumn => {
      const label = i18n ? i18n.fieldLabel(resource.model, f.name, f.label) : f.label;
      return {
        name: f.name,
        column: f.column,
        label,
        widget: f.widget,
        ...(f.enumOptions ? { enumOptions: f.enumOptions } : {}),
      };
    });
}

/**
 * Resolves form field descriptors from `GENERATED_UI_CATALOG[table]`, automatically narrowing
 * FSM-governed `enumOptions` to legal next transitions when editing an existing `currentRow`.
 */
export function resolveUiFormFields(
  resource: VibecodingUiResourceSpec,
  currentRow?: Readonly<Record<string, unknown>> | null,
  i18n?: Pick<VibecodingI18nSnapshot<string>, "fieldLabel">,
): readonly ResolvedUiFormField[] {
  const isEditing = Boolean(currentRow);
  return resource.fields
    .filter((f) => !(f.primaryKey && !isEditing))
    .map((f): ResolvedUiFormField => {
      const label = i18n ? i18n.fieldLabel(resource.model, f.name, f.label) : f.label;
      let enumOptions = f.enumOptions;
      if (isEditing && currentRow && f.transitions && f.enumOptions) {
        const rawCurrent = currentRow[f.name] ?? currentRow[f.column];
        if (typeof rawCurrent === "string") {
          const allowedTargets = new Set<string>([
            rawCurrent,
            ...(f.transitions[rawCurrent] ?? []),
          ]);
          enumOptions = f.enumOptions.filter((opt) => allowedTargets.has(opt.value));
        }
      }
      return {
        name: f.name,
        column: f.column,
        label,
        widget: f.widget,
        required: f.required,
        readOnly: f.readOnlyInForm || (isEditing && f.primaryKey),
        ...(f.placeholder !== undefined ? { placeholder: f.placeholder } : {}),
        ...(enumOptions !== undefined ? { enumOptions } : {}),
        ...(f.relationLookup !== undefined ? { relationLookup: f.relationLookup } : {}),
      };
    });
}

// ============================================================================
// 5. Governed SVAdmin DataProvider Adapter (Zero Raw fetch)
// ============================================================================

export interface VibecodingSvadminListParams {
  readonly resource: string;
  readonly pagination?: { readonly current?: number; readonly pageSize?: number };
  readonly sorters?: ReadonlyArray<{ readonly field: string; readonly order: "asc" | "desc" }>;
  readonly filters?: ReadonlyArray<{
    readonly field: string;
    readonly operator?: "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "contains";
    readonly value: unknown;
  }>;
}

export interface VibecodingSvadminQueryBuilderLike {
  select(
    columns?: string,
    options?: { readonly count?: "exact" | "planned" | "estimated" },
  ): VibecodingSvadminQueryBuilderLike;
  eq(column: string, value: unknown): VibecodingSvadminQueryBuilderLike;
  neq?(column: string, value: unknown): VibecodingSvadminQueryBuilderLike;
  gt?(column: string, value: unknown): VibecodingSvadminQueryBuilderLike;
  gte?(column: string, value: unknown): VibecodingSvadminQueryBuilderLike;
  lt?(column: string, value: unknown): VibecodingSvadminQueryBuilderLike;
  lte?(column: string, value: unknown): VibecodingSvadminQueryBuilderLike;
  ilike?(column: string, pattern: string): VibecodingSvadminQueryBuilderLike;
  order(column: string, options?: { readonly ascending?: boolean }): VibecodingSvadminQueryBuilderLike;
  range(from: number, to: number): VibecodingSvadminQueryBuilderLike;
  insert?(values: Record<string, unknown>): VibecodingSvadminQueryBuilderLike;
  update?(values: Record<string, unknown>): VibecodingSvadminQueryBuilderLike;
  delete?(): VibecodingSvadminQueryBuilderLike;
  single?(): PromiseLike<{ readonly data: unknown; readonly error: { readonly message: string } | null }>;
  then<TResult1 = { readonly data: unknown; readonly count?: number | null; readonly error: { readonly message: string } | null }>(
    onfulfilled?: ((value: { readonly data: unknown; readonly count?: number | null; readonly error: { readonly message: string } | null }) => TResult1 | PromiseLike<TResult1>) | null,
  ): PromiseLike<TResult1>;
}

export interface VibecodingSvadminDataClientLike {
  from(table: string): VibecodingSvadminQueryBuilderLike;
}

export interface VibecodingSvadminCommandHandlers {
  readonly create?: (resource: string, variables: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly update?: (resource: string, id: string | number, variables: Record<string, unknown>) => Promise<Record<string, unknown>>;
  readonly deleteOne?: (resource: string, id: string | number) => Promise<Record<string, unknown>>;
}

export interface VibecodingSvadminDataProvider {
  getList<TRow extends Record<string, unknown> = Record<string, unknown>>(
    params: VibecodingSvadminListParams,
  ): Promise<{ readonly data: TRow[]; readonly total: number }>;
  getOne<TRow extends Record<string, unknown> = Record<string, unknown>>(params: {
    readonly resource: string;
    readonly id: string | number;
  }): Promise<{ readonly data: TRow }>;
  create<TRow extends Record<string, unknown> = Record<string, unknown>>(params: {
    readonly resource: string;
    readonly variables: Record<string, unknown>;
  }): Promise<{ readonly data: TRow }>;
  update<TRow extends Record<string, unknown> = Record<string, unknown>>(params: {
    readonly resource: string;
    readonly id: string | number;
    readonly variables: Record<string, unknown>;
  }): Promise<{ readonly data: TRow }>;
  deleteOne<TRow extends Record<string, unknown> = Record<string, unknown>>(params: {
    readonly resource: string;
    readonly id: string | number;
  }): Promise<{ readonly data: TRow }>;
}

export interface CreateVibecodingSvadminDataProviderOptions {
  readonly client: VibecodingSvadminDataClientLike;
  readonly resources?: Readonly<Record<string, VibecodingUiResourceSpec>>;
  readonly commands?: VibecodingSvadminCommandHandlers;
  readonly realtimeStore?: Pick<VibecodingRealtimeStore, "dispatchCommandConfirmed">;
}

/**
 * Creates a governed SVAdmin DataProvider backed by a typed SupaCloud Postrust/Data client
 * and optional Command mutation handlers (zero raw `fetch()` calls).
 */
export function createVibecodingSvadminDataProvider(
  options: CreateVibecodingSvadminDataProviderOptions,
): VibecodingSvadminDataProvider {
  const resolveResource = (resource: string): { table: string; pk: string } => {
    const spec = options.resources?.[resource];
    if (spec) {
      return {
        table: spec.table,
        pk: spec.primaryKeyColumns[0] ?? "id",
      };
    }
    return { table: resource, pk: "id" };
  };

  const unwrap = async <T>(
    promise: PromiseLike<{ readonly data: unknown; readonly count?: number | null; readonly error: { readonly message: string } | null }>,
  ): Promise<{ data: T; total: number }> => {
    const res = await promise;
    if (res.error) {
      throw new Error(res.error.message);
    }
    const rows = Array.isArray(res.data) ? res.data : [];
    return {
      data: res.data as T,
      total: typeof res.count === "number" ? res.count : rows.length,
    };
  };

  return {
    async getList<TRow extends Record<string, unknown> = Record<string, unknown>>(params: VibecodingSvadminListParams) {
      const { table } = resolveResource(params.resource);
      let query = options.client.from(table).select("*", { count: "exact" });
      for (const filter of params.filters ?? []) {
        const op = filter.operator ?? "eq";
        if (op === "eq") query = query.eq(filter.field, filter.value);
        else if (op === "ne" && query.neq) query = query.neq(filter.field, filter.value);
        else if (op === "gt" && query.gt) query = query.gt(filter.field, filter.value);
        else if (op === "gte" && query.gte) query = query.gte(filter.field, filter.value);
        else if (op === "lt" && query.lt) query = query.lt(filter.field, filter.value);
        else if (op === "lte" && query.lte) query = query.lte(filter.field, filter.value);
        else if (op === "contains" && query.ilike) query = query.ilike(filter.field, `%${String(filter.value)}%`);
      }
      for (const sorter of params.sorters ?? []) {
        query = query.order(sorter.field, { ascending: sorter.order !== "desc" });
      }
      const current = Math.max(1, params.pagination?.current ?? 1);
      const pageSize = Math.max(1, params.pagination?.pageSize ?? 25);
      const from = (current - 1) * pageSize;
      query = query.range(from, from + pageSize - 1);
      const result = await unwrap<TRow[]>(query);
      return { data: result.data ?? [], total: result.total };
    },
    async getOne<TRow extends Record<string, unknown> = Record<string, unknown>>(params: {
      readonly resource: string;
      readonly id: string | number;
    }) {
      const { table, pk } = resolveResource(params.resource);
      const query = options.client.from(table).select("*").eq(pk, params.id);
      const result = await (query.single ? query.single() : query);
      if (result.error) throw new Error(result.error.message);
      const data = Array.isArray(result.data) ? result.data[0] : result.data;
      return { data: data as TRow };
    },
    async create<TRow extends Record<string, unknown> = Record<string, unknown>>(params: {
      readonly resource: string;
      readonly variables: Record<string, unknown>;
    }) {
      const { table } = resolveResource(params.resource);
      if (options.commands?.create) {
        const data = await options.commands.create(params.resource, params.variables);
        options.realtimeStore?.dispatchCommandConfirmed(`${params.resource}.create`, [table]);
        return { data: data as TRow };
      }
      const builder = options.client.from(table);
      if (!builder.insert) throw new Error(`Client does not support insert for resource ${params.resource}`);
      const inserted = builder.insert(params.variables).select("*");
      const result = await (inserted.single ? inserted.single() : inserted);
      if (result.error) throw new Error(result.error.message);
      options.realtimeStore?.dispatchCommandConfirmed(`${params.resource}.create`, [table]);
      const data = Array.isArray(result.data) ? result.data[0] : result.data;
      return { data: data as TRow };
    },
    async update<TRow extends Record<string, unknown> = Record<string, unknown>>(params: {
      readonly resource: string;
      readonly id: string | number;
      readonly variables: Record<string, unknown>;
    }) {
      const { table, pk } = resolveResource(params.resource);
      if (options.commands?.update) {
        const data = await options.commands.update(params.resource, params.id, params.variables);
        options.realtimeStore?.dispatchCommandConfirmed(`${params.resource}.update`, [table, `${table}:${params.id}`]);
        return { data: data as TRow };
      }
      const builder = options.client.from(table);
      if (!builder.update) throw new Error(`Client does not support update for resource ${params.resource}`);
      const updated = builder.update(params.variables).eq(pk, params.id).select("*");
      const result = await (updated.single ? updated.single() : updated);
      if (result.error) throw new Error(result.error.message);
      options.realtimeStore?.dispatchCommandConfirmed(`${params.resource}.update`, [table, `${table}:${params.id}`]);
      const data = Array.isArray(result.data) ? result.data[0] : result.data;
      return { data: data as TRow };
    },
    async deleteOne<TRow extends Record<string, unknown> = Record<string, unknown>>(params: {
      readonly resource: string;
      readonly id: string | number;
    }) {
      const { table, pk } = resolveResource(params.resource);
      if (options.commands?.deleteOne) {
        const data = await options.commands.deleteOne(params.resource, params.id);
        options.realtimeStore?.dispatchCommandConfirmed(`${params.resource}.delete`, [table, `${table}:${params.id}`]);
        return { data: data as TRow };
      }
      const builder = options.client.from(table);
      if (!builder.delete) throw new Error(`Client does not support delete for resource ${params.resource}`);
      const removed = builder.delete().eq(pk, params.id).select("*");
      const result = await (removed.single ? removed.single() : removed);
      if (result.error) throw new Error(result.error.message);
      options.realtimeStore?.dispatchCommandConfirmed(`${params.resource}.delete`, [table, `${table}:${params.id}`]);
      const data = Array.isArray(result.data) ? result.data[0] : result.data;
      return { data: data as TRow };
    },
  };
}
