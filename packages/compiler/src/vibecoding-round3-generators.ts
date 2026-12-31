/**
 * Round-3 Enterprise Vibecoding Auto-Generators for `@supacloud/compiler`:
 * - `projectSupacloudDeployManifestFromGraph`: `@Schedule` / `@Job` / `envSchema` -> `supacloud.json` `backend.schedules`, `backend.functions`, and `secret_names`
 * - `generateCacheTagsFromGraph`: `generated/cache-tags.ts` (typed route `cacheTags` & `@Command` `invalidateTags` registry)
 * - `generateQueryBridgeFromCatalogAndGraph`: `generated/queries.ts` (`@supacloud/query` Realtime invalidation/row-patch & offline outbox bindings)
 * - `generateOutboxEventSchemasFromCatalog`: `generated/events.schema.ts` (CloudEvents 1.0 envelopes from `@@meta("supacloud:outbox")`)
 * - `generateApprovalsFromCatalog`: `generated/approvals.ts` (`@supacloud/approval` XState-compatible durable approval definitions & guard evaluators)
 * - `generateApiSmokeTestsFromGraph`: `generated/api-smoke.ts` (HTTP `401`/`403`/`200` + `@Command` `Idempotency-Key` replay smoke runner)
 * - `generateI18nCatalogFromCatalog`: `generated/i18n.ts` (`zh-CN` / `en-US` bilingual UI & `STANDARD_GOVERNANCE_ERRORS` catalog)
 * - `generateOfficeContractsFromCatalog`: `generated/office-contracts.ts` (PII-redacted Excel import/export & `.docx` template token contracts)
 */

import { emitOutboxProjection, parseZModelFsmTransitions } from "@supacloud/db";
import type { EnvSchemaConfig } from "./architecture-governance";
import type { DataCatalogDocument } from "./data-catalog";
import type { ApplicationGraph, JobNode, JobScheduleNode, RouteNode } from "./types";
import { topoSortCatalogModels } from "./vibecoding-generators";

type CatalogModel = DataCatalogDocument["models"][number];
type CatalogField = CatalogModel["fields"][number];

function pascalCaseIdent(raw: string): string {
  return raw
    .replace(/[^A-Za-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .map((part) => (part ? part[0]!.toUpperCase() + part.slice(1) : ""))
    .join("");
}

function humanizeIdent(raw: string): string {
  return raw
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

function joinHttpPaths(prefix: string, subPath: string): string {
  const a = prefix.trim().replace(/\/+$/, "");
  const b = subPath.trim().replace(/^\/+/, "");
  if (!a && !b) return "/";
  if (!a) return `/${b}`;
  if (!b) return a.startsWith("/") ? a : `/${a}`;
  const merged = `${a}/${b}`;
  return merged.startsWith("/") ? merged : `/${merged}`;
}

function sanitizeSlugName(raw: string): string {
  return (
    raw
      .trim()
      .replace(/[^A-Za-z0-9_-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .toLowerCase()
      .slice(0, 64) || "scheduled-job"
  );
}

// ============================================================================
// 1. Deploy Manifest Convergence (`@Schedule` + `@Job` + `envSchema` -> `supacloud.json`)
// ============================================================================

export interface ProjectedScheduledFunctionSpec {
  readonly name: string;
  readonly slug: string;
  readonly cron: string;
  readonly method: "GET" | "POST";
  readonly overlapPolicy: "skip" | "buffer_one" | "allow";
  readonly maxAttempts: number;
  readonly timeoutSeconds: number;
}

export interface ProjectedBackendFunctionSpec {
  readonly slug: string;
  readonly entrypoint: string;
  readonly verifyJwt: boolean;
  readonly capabilities: {
    readonly background: boolean;
    readonly secrets?: readonly string[];
  };
}

export interface ProjectedSupacloudDeployManifest {
  readonly schedules: readonly ProjectedScheduledFunctionSpec[];
  readonly functions: readonly ProjectedBackendFunctionSpec[];
  readonly requiredSecretNames: readonly string[];
}

const PUBLIC_NON_SECRET_ENV_KEYS = new Set([
  "APP_ENV",
  "NODE_ENV",
  "PORT",
  "HOST",
  "LOG_LEVEL",
  "SUPABASE_URL",
  "SUPABASE_ANON_KEY",
  "PUBLIC_SUPABASE_URL",
  "PUBLIC_SUPABASE_ANON_KEY",
]);

function isLikelySecretEnvKey(key: string): boolean {
  if (PUBLIC_NON_SECRET_ENV_KEYS.has(key)) return false;
  if (key.startsWith("VITE_") || key.startsWith("NEXT_PUBLIC_") || key.startsWith("PUBLIC_")) return false;
  return /(?:SECRET|TOKEN|PASSWORD|PASS|PRIVATE|API_KEY|SIGNING_KEY|WEBHOOK|DSN|DATABASE_URL|SERVICE_ROLE)/i.test(key);
}

/**
 * Projects `@Schedule` / `@Job({ schedule })` declarations and `envSchema` secrets
 * into `supacloud.json`-compatible `backend.schedules`, `backend.functions`, and `secret_names`.
 */
export function projectSupacloudDeployManifestFromGraph(
  graph: ApplicationGraph,
  options: { readonly envSchema?: EnvSchemaConfig } = {},
): ProjectedSupacloudDeployManifest {
  const requiredSecretNames: string[] = [];
  if (options.envSchema) {
    for (const [key, rule] of Object.entries(options.envSchema)) {
      if (rule.required && isLikelySecretEnvKey(key)) {
        requiredSecretNames.push(key);
      }
    }
    requiredSecretNames.sort();
  }

  const schedules: ProjectedScheduledFunctionSpec[] = [];
  const functionsBySlug = new Map<string, ProjectedBackendFunctionSpec>();

  for (const mod of graph.modules) {
    for (const job of (mod.jobs ?? []) as readonly JobNode[]) {
      const sched: JobScheduleNode | undefined = job.schedule;
      if (!sched) continue;
      const slug = sched.slug ? sanitizeSlugName(sched.slug) : sanitizeSlugName(job.name);
      const maxAttempts = Math.min(10, Math.max(1, sched.maxAttempts ?? job.maxAttempts ?? 3));
      const timeoutSeconds = Math.min(300, Math.max(1, sched.timeoutSeconds ?? job.timeoutSec ?? 60));
      schedules.push({
        name: job.name,
        slug,
        cron: sched.cron,
        method: sched.method ?? "POST",
        overlapPolicy: sched.overlapPolicy ?? "skip",
        maxAttempts,
        timeoutSeconds,
      });
      if (!functionsBySlug.has(slug)) {
        functionsBySlug.set(slug, {
          slug,
          entrypoint: `supabase/functions/${slug}/index.ts`,
          verifyJwt: false,
          capabilities: {
            background: true,
            ...(requiredSecretNames.length > 0 ? { secrets: requiredSecretNames } : {}),
          },
        });
      }
    }
  }

  schedules.sort((a, b) => a.name.localeCompare(b.name));
  const functions = [...functionsBySlug.values()].sort((a, b) => a.slug.localeCompare(b.slug));

  return {
    schedules,
    functions,
    requiredSecretNames,
  };
}

/**
 * Non-destructively merges a `ProjectedSupacloudDeployManifest` into a parsed `supacloud.json` document,
 * returning `{ nextConfig, changed, driftReasons }`.
 */
export function mergeDeployManifestIntoSupacloudJson(
  existingRaw: Readonly<Record<string, unknown>>,
  projected: ProjectedSupacloudDeployManifest,
): {
  readonly nextConfig: Record<string, unknown>;
  readonly changed: boolean;
  readonly driftReasons: readonly string[];
} {
  const driftReasons: string[] = [];
  const clone = JSON.parse(JSON.stringify(existingRaw)) as Record<string, unknown>;

  if (projected.schedules.length > 0) {
    const backend = (clone["backend"] && typeof clone["backend"] === "object" && !Array.isArray(clone["backend"])
      ? (clone["backend"] as Record<string, unknown>)
      : {}) as Record<string, unknown>;

    const existingSchedules = Array.isArray(backend["schedules"])
      ? (backend["schedules"] as Array<Record<string, unknown>>)
      : [];
    const scheduleByName = new Map<string, Record<string, unknown>>();
    for (const item of existingSchedules) {
      if (item && typeof item["name"] === "string") {
        scheduleByName.set(item["name"], item);
      }
    }

    for (const sched of projected.schedules) {
      const prev = scheduleByName.get(sched.name);
      if (
        !prev
        || prev["cron"] !== sched.cron
        || prev["slug"] !== sched.slug
        || prev["overlapPolicy"] !== sched.overlapPolicy
      ) {
        driftReasons.push(`schedule:${sched.name}(${sched.cron})`);
        scheduleByName.set(sched.name, { ...prev, ...sched });
      }
    }
    backend["schedules"] = [...scheduleByName.values()];

    // `supacloud.schema.json` requires `backend.functions` when `backend.schedules` is configured
    const existingFunctions = Array.isArray(backend["functions"])
      ? (backend["functions"] as Array<Record<string, unknown>>)
      : [];
    const fnBySlug = new Map<string, Record<string, unknown>>();
    for (const fn of existingFunctions) {
      if (fn && typeof fn["slug"] === "string") {
        fnBySlug.set(fn["slug"], fn);
      }
    }
    for (const fn of projected.functions) {
      if (!fnBySlug.has(fn.slug)) {
        driftReasons.push(`function:${fn.slug}`);
        fnBySlug.set(fn.slug, { ...fn });
      }
    }
    if (fnBySlug.size > 0) {
      backend["functions"] = [...fnBySlug.values()];
    }
    clone["backend"] = backend;
  }

  if (projected.requiredSecretNames.length > 0) {
    const defaultEnv =
      typeof clone["default_environment"] === "string" && clone["default_environment"].trim()
        ? clone["default_environment"].trim()
        : "production";
    const ctx = (clone["context"] && typeof clone["context"] === "object" && !Array.isArray(clone["context"])
      ? (clone["context"] as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    const envs = (ctx["environments"] && typeof ctx["environments"] === "object" && !Array.isArray(ctx["environments"])
      ? (ctx["environments"] as Record<string, unknown>)
      : {}) as Record<string, unknown>;
    const targetEnvNames = Object.keys(envs).length > 0 ? Object.keys(envs) : [defaultEnv];
    for (const envName of targetEnvNames) {
      const envObj = (envs[envName] && typeof envs[envName] === "object" && !Array.isArray(envs[envName])
        ? (envs[envName] as Record<string, unknown>)
        : {}) as Record<string, unknown>;
      const curSecrets = new Set<string>(
        Array.isArray(envObj["secret_names"])
          ? (envObj["secret_names"] as unknown[]).filter((x): x is string => typeof x === "string")
          : [],
      );
      let added = false;
      for (const reqKey of projected.requiredSecretNames) {
        if (!curSecrets.has(reqKey)) {
          curSecrets.add(reqKey);
          driftReasons.push(`secret:${envName}.${reqKey}`);
          added = true;
        }
      }
      if (added) {
        envObj["secret_names"] = [...curSecrets].sort();
        envs[envName] = envObj;
      }
    }
    if (driftReasons.some((r) => r.startsWith("secret:"))) {
      ctx["environments"] = envs;
      clone["context"] = ctx;
    }
  }

  const changed = JSON.stringify(clone) !== JSON.stringify(existingRaw);
  return {
    nextConfig: clone,
    changed,
    driftReasons,
  };
}

// ============================================================================
// 2. Typed CacheTag Registry (`generated/cache-tags.ts`) & Query Bridge (`generated/queries.ts`)
// ============================================================================

export function generateCacheTagsFromGraph(
  graph: ApplicationGraph,
  catalog?: DataCatalogDocument,
): string {
  const readTags = new Set<string>();
  const writeInvalidateTags = new Set<string>();
  const routeBindings: Array<{
    readonly method: string;
    readonly path: string;
    readonly cacheTags: readonly string[];
    readonly invalidateTags: readonly string[];
    readonly command: string | null;
  }> = [];

  for (const mod of graph.modules) {
    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        const fullPath = joinHttpPaths(ctrl.path, route.path);
        const cTags = route.tags ?? [];
        const iTags = route.invalidateTags ?? [];
        for (const t of cTags) readTags.add(t);
        for (const t of iTags) writeInvalidateTags.add(t);
        if (cTags.length > 0 || iTags.length > 0) {
          routeBindings.push({
            method: route.method,
            path: fullPath,
            cacheTags: cTags,
            invalidateTags: iTags,
            command: route.command ?? null,
          });
        }
      }
    }
  }

  const tableTags = new Set<string>();
  if (catalog) {
    for (const model of catalog.models) {
      if (model.ignored) continue;
      tableTags.add(model.table);
      tableTags.add(`${model.schema}.${model.table}`);
    }
  }

  const allTags = [...new Set<string>([...readTags, ...writeInvalidateTags, ...tableTags])].sort();
  const orphanInvalidate = [...writeInvalidateTags].filter((t) => !readTags.has(t) && !tableTags.has(t)).sort();

  const tagUnion = allTags.length > 0 ? allTags.map((t) => JSON.stringify(t)).join(" | ") : "string";
  const constEntries = allTags.map((t) => {
    const key = t.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^([0-9])/, "_$1").toUpperCase();
    return `  ${JSON.stringify(key)}: ${JSON.stringify(t)},`;
  });

  return [
    "// GENERATED BY @supacloud/compiler — DO NOT EDIT MANUALLY",
    "",
    `export type GeneratedCacheTag = ${tagUnion};`,
    "",
    "export const GENERATED_CACHE_TAGS = {",
    ...constEntries,
    "} as const;",
    "",
    "export interface GeneratedRouteCacheBinding {",
    "  readonly method: string;",
    "  readonly path: string;",
    "  readonly cacheTags: readonly GeneratedCacheTag[];",
    "  readonly invalidateTags: readonly GeneratedCacheTag[];",
    "  readonly command: string | null;",
    "}",
    "",
    "export const ROUTE_CACHE_TAG_BINDINGS: readonly GeneratedRouteCacheBinding[] = [",
    ...routeBindings.map(
      (b) =>
        `  { method: ${JSON.stringify(b.method)}, path: ${JSON.stringify(b.path)}, cacheTags: [${b.cacheTags.map((t) => JSON.stringify(t)).join(", ")}], invalidateTags: [${b.invalidateTags.map((t) => JSON.stringify(t)).join(", ")}], command: ${b.command ? JSON.stringify(b.command) : "null"} },`,
    ),
    "];",
    "",
    `export const ORPHAN_INVALIDATE_TAGS: readonly string[] = [${orphanInvalidate.map((t) => JSON.stringify(t)).join(", ")}];`,
    "",
  ].join("\n");
}

function extractRealtimeChannelMap(zmodelSource?: string): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  if (!zmodelSource) return out;
  const lines = zmodelSource.split(/\r?\n/);
  let currentModel: string | null = null;
  let braceDepth = 0;
  for (const raw of lines) {
    const trimmed = raw.trim();
    const header = /^model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/.exec(trimmed);
    if (header && braceDepth === 0) {
      currentModel = header[1]!;
      braceDepth = 1;
      continue;
    }
    if (currentModel) {
      for (const ch of trimmed) {
        if (ch === "{") braceDepth += 1;
        else if (ch === "}") braceDepth -= 1;
      }
      const chMatch = /^@@meta\(\s*"supacloud:realtimeChannel"\s*,\s*"([^"]+)"\s*\)/.exec(trimmed);
      if (chMatch) {
        out.set(currentModel, chMatch[1]!);
      }
      if (braceDepth <= 0) {
        currentModel = null;
        braceDepth = 0;
      }
    }
  }
  return out;
}

/**
 * Generates `generated/queries.ts` connecting ZModel tables, PK columns, Realtime channel patterns,
 * controller `cacheTags`, and idempotent `@Command` offline outbox descriptors directly to `@supacloud/query`.
 */
export function generateQueryBridgeFromCatalogAndGraph(
  catalog: DataCatalogDocument,
  graph: ApplicationGraph,
  zmodelSource?: string,
): string {
  const orderedModels = topoSortCatalogModels(catalog, zmodelSource);
  const channelByModel = extractRealtimeChannelMap(zmodelSource);

  const allReadTags = new Set<string>();
  const offlineCommands: Array<{
    readonly name: string;
    readonly method: string;
    readonly path: string;
    readonly invalidateTags: readonly string[];
  }> = [];

  for (const mod of graph.modules) {
    const routeByCmd = new Map<string, { method: string; path: string; invalidateTags: readonly string[] }>();
    for (const ctrl of mod.controllers) {
      for (const r of ctrl.routes) {
        for (const t of r.tags ?? []) allReadTags.add(t);
        if (r.command) {
          routeByCmd.set(r.command, {
            method: r.method,
            path: joinHttpPaths(ctrl.path, r.path),
            invalidateTags: r.invalidateTags ?? [],
          });
        }
      }
    }
    for (const cmd of mod.commands) {
      if (cmd.idempotency === "required") {
        const bound = routeByCmd.get(cmd.className) ?? routeByCmd.get(cmd.name);
        offlineCommands.push({
          name: cmd.name,
          method: bound?.method ?? "POST",
          path: bound?.path ?? `/commands/${cmd.name}`,
          invalidateTags: bound?.invalidateTags ?? [],
        });
      }
    }
  }

  offlineCommands.sort((a, b) => a.name.localeCompare(b.name));

  const lines: string[] = [
    "// GENERATED BY @supacloud/compiler — DO NOT EDIT MANUALLY",
    "",
    "export interface GeneratedRealtimeTableQueryBinding {",
    "  readonly model: string;",
    "  readonly schema: string;",
    "  readonly table: string;",
    "  readonly primaryKeyColumns: readonly string[];",
    "  readonly channelPattern: string | null;",
    "  readonly invalidationTopic?: string;",
    "  readonly invalidateTags: readonly string[];",
    "}",
    "",
    "export interface GeneratedRealtimeEventPayload {",
    "  readonly schema: string;",
    "  readonly table: string;",
    "  readonly eventType: \"INSERT\" | \"UPDATE\" | \"DELETE\";",
    "  readonly newRow?: Readonly<Record<string, unknown>> | null;",
    "  readonly oldRow?: Readonly<Record<string, unknown>> | null;",
    "}",
    "",
    "export interface GeneratedOfflineOutboxCommandSpec {",
    "  readonly name: string;",
    "  readonly method: string;",
    "  readonly path: string;",
    "  readonly invalidateTags: readonly string[];",
    "}",
    "",
    "export const GENERATED_REALTIME_QUERY_BINDINGS: Readonly<Record<string, GeneratedRealtimeTableQueryBinding>> = {",
  ];

  for (const model of orderedModels) {
    const pkCols = model.fields.filter((f) => !f.ignored && f.id).map((f) => f.column);
    if (pkCols.length === 0) pkCols.push("id");
    const matchingTags = new Set<string>([model.table]);
    for (const tag of allReadTags) {
      if (tag === model.table || tag.startsWith(`${model.table}:`) || tag.includes(model.table.replaceAll("_", "-"))) {
        matchingTags.add(tag);
      }
    }
    const channel = channelByModel.get(model.name) ?? null;
    lines.push(
      `  ${JSON.stringify(`${model.schema}.${model.table}`)}: {`,
      `    model: ${JSON.stringify(model.name)},`,
      `    schema: ${JSON.stringify(model.schema)},`,
      `    table: ${JSON.stringify(model.table)},`,
      `    primaryKeyColumns: [${pkCols.map((c) => JSON.stringify(c)).join(", ")}],`,
      `    channelPattern: ${channel ? JSON.stringify(channel) : "null"},`,
      `    invalidationTopic: ${JSON.stringify(`invalidation:${model.schema}:${model.table}`)},`,
      `    invalidateTags: [${[...matchingTags].sort().map((t) => JSON.stringify(t)).join(", ")}],`,
      `  },`,
    );
  }
  lines.push("};", "");

  lines.push(
    "export const GENERATED_OFFLINE_OUTBOX_COMMANDS: Readonly<Record<string, GeneratedOfflineOutboxCommandSpec>> = {",
    ...offlineCommands.map(
      (c) =>
        `  ${JSON.stringify(c.name)}: { name: ${JSON.stringify(c.name)}, method: ${JSON.stringify(c.method)}, path: ${JSON.stringify(c.path)}, invalidateTags: [${c.invalidateTags.map((t) => JSON.stringify(t)).join(", ")}] },`,
    ),
    "};",
    "",
    "export function extractRealtimeRowPrimaryKey(",
    "  binding: GeneratedRealtimeTableQueryBinding,",
    "  row: Readonly<Record<string, unknown>> | null | undefined,",
    "): string | null {",
    "  if (!row) return null;",
    "  const parts: string[] = [];",
    "  for (const col of binding.primaryKeyColumns) {",
    "    const val = row[col];",
    "    if (val === undefined || val === null) return null;",
    "    parts.push(String(val));",
    "  }",
    "  return parts.join(\":\");",
    "}",
    "",
    "export function createGeneratedRealtimeTableDispatcher(handlers: {",
    "  readonly onInvalidateTags: (tags: readonly string[]) => void | Promise<void>;",
    "  readonly onRowPatch?: (input: { readonly tableKey: string; readonly pk: string | null; readonly eventType: \"INSERT\" | \"UPDATE\" | \"DELETE\"; readonly row: Readonly<Record<string, unknown>> | null }) => void;",
    "}) {",
    "  return async function dispatchRealtimePayload(payload: GeneratedRealtimeEventPayload): Promise<boolean> {",
    "    const tableKey = `${payload.schema}.${payload.table}`;",
    "    const binding = GENERATED_REALTIME_QUERY_BINDINGS[tableKey];",
    "    if (!binding) return false;",
    "    const activeRow = payload.eventType === \"DELETE\" ? (payload.oldRow ?? null) : (payload.newRow ?? null);",
    "    const pk = extractRealtimeRowPrimaryKey(binding, activeRow);",
    "    if (handlers.onRowPatch) {",
    "      handlers.onRowPatch({ tableKey, pk, eventType: payload.eventType, row: activeRow });",
    "    }",
    "    await handlers.onInvalidateTags(binding.invalidateTags);",
    "    return true;",
    "  };",
    "}",
    "",
  );

  return lines.join("\n");
}

// ============================================================================
// 3. Outbox CloudEvents 1.0 Schemas (`generated/events.schema.ts`)
// ============================================================================

function tsTypeForOutboxField(
  field: CatalogField,
  enumNames: ReadonlySet<string>,
  isPii: boolean,
): string {
  if (isPii) {
    return field.optional ? "\"[REDACTED]\" | null" : "\"[REDACTED]\"";
  }
  let base: string;
  if (field.kind === "enum" && enumNames.has(field.typeName)) {
    base = "string";
  } else {
    switch (field.typeName) {
      case "Int":
      case "Float":
      case "Decimal":
        base = "number";
        break;
      case "Boolean":
        base = "boolean";
        break;
      case "Json":
        base = "Readonly<Record<string, unknown>>";
        break;
      default:
        base = "string";
        break;
    }
  }
  if (field.array) base = `readonly (${base})[]`;
  if (field.optional) base = `${base} | null`;
  return base;
}

export function generateOutboxEventSchemasFromCatalog(
  catalog: DataCatalogDocument,
  zmodelSource?: string,
): string {
  const projected = zmodelSource ? emitOutboxProjection(zmodelSource) : { models: [], ddlArtifacts: [] };
  const modelByName = new Map(catalog.models.map((m) => [m.name, m]));
  const enumNames = new Set(catalog.enums.map((e) => e.name));

  const lines: string[] = [
    "// GENERATED BY @supacloud/compiler — DO NOT EDIT MANUALLY",
    "",
    "export interface CloudEventsOutboxEnvelope<TEventType extends string, TData> {",
    "  readonly specversion: \"1.0\";",
    "  readonly type: TEventType;",
    "  readonly source: string;",
    "  readonly subject: string;",
    "  readonly tenant_id: string | null;",
    "  readonly actor_id: string | null;",
    "  readonly time: string;",
    "  readonly data: TData;",
    "}",
    "",
    "export interface GeneratedOutboxChannelMetadata {",
    "  readonly modelName: string;",
    "  readonly sourceTable: string;",
    "  readonly queueName: string;",
    "  readonly eventTypes: readonly string[];",
    "  readonly redactedColumns: readonly string[];",
    "}",
    "",
  ];

  const channelEntries: string[] = [];

  for (const spec of projected.models) {
    const catModel = modelByName.get(spec.modelName);
    const piiSet = new Set(spec.piiColumns);
    const eventTypes = spec.events.map((e) => `${spec.table}.${e}`);
    const eventUnion = eventTypes.map((e) => JSON.stringify(e)).join(" | ");
    const ident = pascalCaseIdent(spec.modelName);

    lines.push(`export interface ${ident}OutboxRowData {`);
    for (const f of catModel?.fields ?? []) {
      if (f.ignored || f.kind === "relation") continue;
      lines.push(`  readonly ${JSON.stringify(f.column)}: ${tsTypeForOutboxField(f, enumNames, piiSet.has(f.column))};`);
    }
    lines.push("}", "");

    lines.push(
      `export type ${ident}OutboxEventType = ${eventUnion};`,
      `export type ${ident}OutboxEnvelope = CloudEventsOutboxEnvelope<${ident}OutboxEventType, ${ident}OutboxRowData>;`,
      "",
      `export function is${ident}OutboxEnvelope(value: unknown): value is ${ident}OutboxEnvelope {`,
      `  if (!value || typeof value !== "object") return false;`,
      `  const rec = value as Record<string, unknown>;`,
      `  return rec["specversion"] === "1.0" && rec["source"] === ${JSON.stringify(`${spec.schema}.${spec.table}`)} && typeof rec["type"] === "string" && [${eventTypes.map((e) => JSON.stringify(e)).join(", ")}].includes(rec["type"]);`,
      `}`,
      "",
    );

    channelEntries.push(
      `  ${JSON.stringify(spec.queueName)}: { modelName: ${JSON.stringify(spec.modelName)}, sourceTable: ${JSON.stringify(`${spec.schema}.${spec.table}`)}, queueName: ${JSON.stringify(spec.queueName)}, eventTypes: [${eventTypes.map((e) => JSON.stringify(e)).join(", ")}], redactedColumns: [${spec.piiColumns.map((c) => JSON.stringify(c)).join(", ")}] },`,
    );
  }

  lines.push(
    "export const GENERATED_OUTBOX_CHANNELS: Readonly<Record<string, GeneratedOutboxChannelMetadata>> = {",
    ...channelEntries,
    "};",
    "",
  );

  return lines.join("\n");
}

// ============================================================================
// 4. Durable XState-Compatible Approval Contracts (`generated/approvals.ts`)
// ============================================================================

interface ParsedApprovalEdge {
  readonly from: string;
  readonly event: string;
  readonly to: string;
  readonly guard: string;
}

interface ParsedApprovalSpec {
  readonly modelName: string;
  readonly key: string;
  readonly version: string;
  readonly initial: string;
  readonly states: readonly string[];
  readonly terminal: readonly string[];
  readonly transitions: readonly ParsedApprovalEdge[];
}

function parseZModelApprovalSpecs(zmodelSource?: string): readonly ParsedApprovalSpec[] {
  if (!zmodelSource) return [];
  const fsmMap = parseZModelFsmTransitions(zmodelSource);
  const specs: ParsedApprovalSpec[] = [];

  const lines = zmodelSource.split(/\r?\n/);
  let currentModel: string | null = null;
  let braceDepth = 0;
  let approvalMetaList: string[] = [];

  const flushModel = (modelName: string, rawMetas: readonly string[]) => {
    if (rawMetas.length === 0) return;
    for (const raw of rawMetas) {
      const kv = new Map<string, string>();
      for (const part of raw.split(";")) {
        const eq = part.indexOf("=");
        if (eq > 0) {
          kv.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
        }
      }

      const edges: ParsedApprovalEdge[] = [];
      const statesSet = new Set<string>();
      const rawEvents = kv.get("events");
      if (rawEvents) {
        // Syntax: `submit:draft->submitted[guard:canSubmit],approve:submitted->approved`
        for (const item of rawEvents.split(",")) {
          const m = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*([A-Za-z_][A-Za-z0-9_-]*)\s*->\s*([A-Za-z_][A-Za-z0-9_-]*)(?:\[\s*guard\s*:\s*([A-Za-z_][A-Za-z0-9_]*)\s*\])?$/.exec(
            item.trim(),
          );
          if (!m) continue;
          const event = m[1]!;
          const from = m[2]!;
          const to = m[3]!;
          const guard = m[4] ?? `can${pascalCaseIdent(event)}`;
          statesSet.add(from);
          statesSet.add(to);
          edges.push({ from, event, to, guard });
        }
      } else {
        // Synthesize from `@@meta("supacloud:transitions", ...)` on the same model
        const fsmList = fsmMap.get(modelName) ?? [];
        const firstFsm = fsmList[0];
        if (firstFsm) {
          for (const [from, targets] of Object.entries(firstFsm.transitions)) {
            statesSet.add(from);
            for (const to of targets) {
              statesSet.add(to);
              edges.push({
                from,
                event: to,
                to,
                guard: `can${pascalCaseIdent(to)}`,
              });
            }
          }
        }
      }

      if (edges.length === 0) continue;
      const allStates = [...statesSet];
      const fromSet = new Set(edges.map((e) => e.from));
      const toSet = new Set(edges.map((e) => e.to));
      const inferredInitial = allStates.find((s) => !toSet.has(s)) ?? allStates[0]!;
      const inferredTerminals = allStates.filter((s) => !fromSet.has(s));

      const initial = kv.get("initial") ?? inferredInitial;
      const terminal = kv.get("terminal")
        ? kv.get("terminal")!.split("|").map((s) => s.trim()).filter(Boolean)
        : inferredTerminals.length > 0
          ? inferredTerminals
          : [allStates[allStates.length - 1]!];

      specs.push({
        modelName,
        key: kv.get("key") ?? `${modelName.toLowerCase()}-approval`,
        version: kv.get("version") ?? "v1",
        initial,
        states: allStates,
        terminal,
        transitions: edges,
      });
    }
  };

  for (const raw of lines) {
    const trimmed = raw.trim();
    const header = /^model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/.exec(trimmed);
    if (header && braceDepth === 0) {
      currentModel = header[1]!;
      braceDepth = 1;
      approvalMetaList = [];
      continue;
    }
    if (currentModel) {
      for (const ch of trimmed) {
        if (ch === "{") braceDepth += 1;
        else if (ch === "}") braceDepth -= 1;
      }
      const metaMatch = /^@@meta\(\s*"supacloud:approval"\s*,\s*"((?:[^"\\]|\\.)*)"\s*\)/.exec(trimmed);
      if (metaMatch) {
        approvalMetaList.push(metaMatch[1]!.replace(/\\(["\\])/g, "$1"));
      }
      if (braceDepth <= 0) {
        flushModel(currentModel, approvalMetaList);
        currentModel = null;
        braceDepth = 0;
        approvalMetaList = [];
      }
    }
  }

  return specs;
}

/**
 * Generates `generated/approvals.ts` directly compatible with `@supacloud/approval`'s
 * `ApprovalDefinition<State, Event>` & `createApprovalModel(definition, guards)`.
 */
export function generateApprovalsFromCatalog(
  catalog: DataCatalogDocument,
  zmodelSource?: string,
): string {
  void catalog;
  const specs = parseZModelApprovalSpecs(zmodelSource);
  const lines: string[] = [
    "// GENERATED BY @supacloud/compiler — DO NOT EDIT MANUALLY",
    "",
    "export interface GeneratedApprovalTransition<TState extends string = string, TEvent extends string = string> {",
    "  readonly from: TState;",
    "  readonly event: TEvent;",
    "  readonly to: TState;",
    "  readonly guard: string;",
    "}",
    "",
    "export interface GeneratedApprovalDefinition<TState extends string = string, TEvent extends string = string> {",
    "  readonly key: string;",
    "  readonly version: string;",
    "  readonly initial: TState;",
    "  readonly states: readonly TState[];",
    "  readonly terminal: readonly TState[];",
    "  readonly transitions: readonly GeneratedApprovalTransition<TState, TEvent>[];",
    "}",
    "",
    "export type GeneratedGuardDecision =",
    "  | { readonly allowed: true }",
    "  | { readonly allowed: false; readonly reason: string };",
    "",
  ];

  for (const spec of specs) {
    const ident = pascalCaseIdent(spec.modelName);
    const stateUnion = spec.states.map((s) => JSON.stringify(s)).join(" | ");
    const uniqueEvents = [...new Set(spec.transitions.map((t) => t.event))];
    const eventUnion = uniqueEvents.map((e) => JSON.stringify(e)).join(" | ");
    const uniqueGuards = [...new Set(spec.transitions.map((t) => t.guard))];

    lines.push(
      `export type ${ident}ApprovalState = ${stateUnion};`,
      `export type ${ident}ApprovalEvent = ${eventUnion};`,
      "",
      `export interface ${ident}ApprovalGuards<TContext = Readonly<Record<string, unknown>>> {`,
      ...uniqueGuards.map(
        (g) =>
          `  readonly ${JSON.stringify(g)}: (context: Readonly<TContext>, scope: { readonly tenantId: string; readonly entityId: string; readonly state: ${ident}ApprovalState; readonly rowVersion: number; readonly actorId: string; readonly event: ${ident}ApprovalEvent }) => GeneratedGuardDecision;`,
      ),
      `}`,
      "",
      `export const ${ident.toUpperCase()}_APPROVAL_DEFINITION: GeneratedApprovalDefinition<${ident}ApprovalState, ${ident}ApprovalEvent> = {`,
      `  key: ${JSON.stringify(spec.key)},`,
      `  version: ${JSON.stringify(spec.version)},`,
      `  initial: ${JSON.stringify(spec.initial)},`,
      `  states: [${spec.states.map((s) => JSON.stringify(s)).join(", ")}],`,
      `  terminal: [${spec.terminal.map((s) => JSON.stringify(s)).join(", ")}],`,
      `  transitions: [`,
      ...spec.transitions.map(
        (t) =>
          `    { from: ${JSON.stringify(t.from)}, event: ${JSON.stringify(t.event)}, to: ${JSON.stringify(t.to)}, guard: ${JSON.stringify(t.guard)} },`,
      ),
      `  ],`,
      `};`,
      "",
    );
  }

  lines.push(
    "export const GENERATED_APPROVAL_DEFINITIONS: Readonly<Record<string, GeneratedApprovalDefinition>> = {",
    ...specs.map((s) => `  ${JSON.stringify(s.modelName)}: ${pascalCaseIdent(s.modelName).toUpperCase()}_APPROVAL_DEFINITION,`),
    "};",
    "",
    "export function evaluateGeneratedApprovalProposal<TState extends string, TEvent extends string, TContext>(",
    "  definition: GeneratedApprovalDefinition<TState, TEvent>,",
    "  guards: Readonly<Record<string, (context: Readonly<TContext>, scope: { readonly tenantId: string; readonly entityId: string; readonly state: TState; readonly rowVersion: number; readonly actorId: string; readonly event: TEvent }) => GeneratedGuardDecision>>,",
    "  input: { readonly tenantId: string; readonly entityId: string; readonly state: TState; readonly rowVersion: number; readonly expectedRowVersion: number; readonly actorId: string; readonly event: TEvent; readonly context: Readonly<TContext> },",
    "): { readonly kind: \"proposal\"; readonly nextState: TState } | { readonly kind: \"blocked\"; readonly code: \"stale_version\" | \"invalid_transition\" | \"guard_denied\"; readonly reasons: readonly string[] } {",
    "  if (input.rowVersion !== input.expectedRowVersion) {",
    "    return { kind: \"blocked\", code: \"stale_version\", reasons: [\"row_version_mismatch\"] };",
    "  }",
    "  const candidates = definition.transitions.filter((t) => t.from === input.state && t.event === input.event);",
    "  if (candidates.length === 0) {",
    "    return { kind: \"blocked\", code: \"invalid_transition\", reasons: [`No transition from ${input.state} on ${input.event}`] };",
    "  }",
    "  const reasons: string[] = [];",
    "  for (const edge of candidates) {",
    "    const guardFn = guards[edge.guard];",
    "    if (!guardFn) continue;",
    "    const decision = guardFn(input.context, { tenantId: input.tenantId, entityId: input.entityId, state: input.state, rowVersion: input.rowVersion, actorId: input.actorId, event: input.event });",
    "    if (decision.allowed) {",
    "      return { kind: \"proposal\", nextState: edge.to };",
    "    }",
    "    reasons.push(decision.reason);",
    "  }",
    "  return { kind: \"blocked\", code: \"guard_denied\", reasons };",
    "}",
    "",
  );

  return lines.join("\n");
}

// ============================================================================
// 5. HTTP Route & `@Command` Idempotency Smoke Suite (`generated/api-smoke.ts`)
// ============================================================================

export function generateApiSmokeTestsFromGraph(graph: ApplicationGraph): string {
  interface SmokeRouteEntry {
    readonly moduleName: string;
    readonly method: RouteNode["method"];
    readonly path: string;
    readonly permission: string | null;
    readonly commandName: string | null;
    readonly requiresIdempotency: boolean;
  }

  const entries: SmokeRouteEntry[] = [];
  for (const mod of graph.modules) {
    const cmdByName = new Map(mod.commands.flatMap((c) => [[c.name, c] as const, [c.className, c] as const]));
    for (const ctrl of mod.controllers) {
      for (const route of ctrl.routes) {
        const cmd = route.command ? cmdByName.get(route.command) : undefined;
        entries.push({
          moduleName: mod.name,
          method: route.method,
          path: joinHttpPaths(ctrl.path, route.path),
          permission: route.permission ?? cmd?.permission ?? null,
          commandName: cmd?.name ?? route.command ?? null,
          requiresIdempotency: cmd?.idempotency === "required",
        });
      }
    }
  }

  entries.sort((a, b) => `${a.path}:${a.method}`.localeCompare(`${b.path}:${b.method}`));

  return [
    "// GENERATED BY @supacloud/compiler — DO NOT EDIT MANUALLY",
    "",
    "export interface GeneratedApiSmokeRouteCase {",
    "  readonly moduleName: string;",
    "  readonly method: string;",
    "  readonly path: string;",
    "  readonly permission: string | null;",
    "  readonly commandName: string | null;",
    "  readonly requiresIdempotency: boolean;",
    "}",
    "",
    "export interface ApiSmokeFetchTarget {",
    "  handle(request: Request): Promise<Response>;",
    "}",
    "",
    "export interface ApiSmokeAssertionResult {",
    "  readonly route: string;",
    "  readonly check: \"anon_guard\" | \"idempotency_replay\";",
    "  readonly passed: boolean;",
    "  readonly status: number;",
    "  readonly detail: string;",
    "}",
    "",
    "export const GENERATED_API_SMOKE_CASES: readonly GeneratedApiSmokeRouteCase[] = [",
    ...entries.map(
      (e) =>
        `  { moduleName: ${JSON.stringify(e.moduleName)}, method: ${JSON.stringify(e.method)}, path: ${JSON.stringify(e.path)}, permission: ${e.permission ? JSON.stringify(e.permission) : "null"}, commandName: ${e.commandName ? JSON.stringify(e.commandName) : "null"}, requiresIdempotency: ${e.requiresIdempotency} },`,
    ),
    "];",
    "",
    "function materializeSmokePath(pattern: string): string {",
    "  return pattern.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_m, p1: string) => `smoke_${p1}_1`);",
    "}",
    "",
    "export async function runGeneratedApiSmokeSuite(",
    "  app: ApiSmokeFetchTarget,",
    "  options: {",
    "    readonly baseUrl?: string;",
    "    readonly authHeaders?: Readonly<Record<string, string>>;",
    "    readonly sampleBodiesByCommand?: Readonly<Record<string, unknown>>;",
    "  } = {},",
    "): Promise<{ readonly ok: boolean; readonly results: readonly ApiSmokeAssertionResult[] }> {",
    "  const fallbackOrigin = [\"http\", \"://\", \"localhost\"].join(\"\");",
    "  const baseUrl = (options.baseUrl ?? fallbackOrigin).replace(/\\/+$/, \"\");",
    "  const results: ApiSmokeAssertionResult[] = [];",
    "",
    "  for (const spec of GENERATED_API_SMOKE_CASES) {",
    "    const targetUrl = `${baseUrl}${materializeSmokePath(spec.path)}`;",
    "    if (spec.permission !== null) {",
    "      const anonReq = new Request(targetUrl, {",
    "        method: spec.method,",
    "        headers: { \"content-type\": \"application/json\" },",
    "        ...(spec.method !== \"GET\" && spec.method !== \"HEAD\" ? { body: \"{}\" } : {}),",
    "      });",
    "      const anonRes = await app.handle(anonReq);",
    "      const passed = anonRes.status === 401 || anonRes.status === 403;",
    "      results.push({",
    "        route: `${spec.method} ${spec.path}`,",
    "        check: \"anon_guard\",",
    "        passed,",
    "        status: anonRes.status,",
    "        detail: passed ? `Unauthenticated caller rejected (${anonRes.status})` : `Expected 401/403 for permission ${spec.permission}, got ${anonRes.status}`,",
    "      });",
    "    }",
    "    if (spec.requiresIdempotency && spec.commandName && options.authHeaders) {",
    "      const payload = options.sampleBodiesByCommand?.[spec.commandName];",
    "      if (payload !== undefined) {",
    "        const idemKey = `smoke-idem-${spec.commandName}-1`;",
    "        const buildReq = () => new Request(targetUrl, {",
    "          method: spec.method,",
    "          headers: { \"content-type\": \"application/json\", \"Idempotency-Key\": idemKey, ...options.authHeaders },",
    "          body: JSON.stringify(payload),",
    "        });",
    "        const first = await app.handle(buildReq());",
    "        const second = await app.handle(buildReq());",
    "        const passed = first.status === second.status && first.status < 500;",
    "        results.push({",
    "          route: `${spec.method} ${spec.path}`,",
    "          check: \"idempotency_replay\",",
    "          passed,",
    "          status: second.status,",
    "          detail: `First=${first.status}, Replay=${second.status}`,",
    "        });",
    "      }",
    "    }",
    "  }",
    "",
    "  return { ok: results.every((r) => r.passed), results };",
    "}",
    "",
  ].join("\n");
}

// ============================================================================
// 6. Bilingual i18n Dictionary & Error Catalog (`generated/i18n.ts`)
// ============================================================================

interface ParsedI18nDoc {
  readonly zhCN?: string;
  readonly enUS?: string;
}

function parseI18nTag(docText: string): ParsedI18nDoc {
  const raw = /@ui\.i18n\(\s*"([^"]+)"\s*\)/.exec(docText)?.[1];
  if (!raw) return {};
  let zhCN: string | undefined;
  let enUS: string | undefined;
  for (const part of raw.split(",")) {
    const colon = part.indexOf(":");
    if (colon <= 0) continue;
    const lang = part.slice(0, colon).trim().toLowerCase();
    const val = part.slice(colon + 1).trim();
    if (!val) continue;
    if (lang === "zh" || lang === "zh-cn") zhCN = val;
    else if (lang === "en" || lang === "en-us") enUS = val;
  }
  return {
    ...(zhCN !== undefined ? { zhCN } : {}),
    ...(enUS !== undefined ? { enUS } : {}),
  };
}

function extractZModelI18nOverrides(zmodelSource?: string): {
  readonly modelI18n: ReadonlyMap<string, ParsedI18nDoc>;
  readonly fieldI18n: ReadonlyMap<string, ParsedI18nDoc>;
} {
  const modelI18n = new Map<string, ParsedI18nDoc>();
  const fieldI18n = new Map<string, ParsedI18nDoc>();
  if (!zmodelSource) return { modelI18n, fieldI18n };

  const lines = zmodelSource.split(/\r?\n/);
  let pendingDocs: string[] = [];
  let currentModel: string | null = null;
  let braceDepth = 0;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("///")) {
      pendingDocs.push(trimmed.slice(3).trim());
      continue;
    }
    const header = /^model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/.exec(trimmed);
    if (header && braceDepth === 0) {
      currentModel = header[1]!;
      braceDepth = 1;
      const parsed = parseI18nTag(pendingDocs.join(" "));
      if (parsed.zhCN || parsed.enUS) modelI18n.set(currentModel, parsed);
      pendingDocs = [];
      continue;
    }
    if (currentModel) {
      for (const ch of trimmed) {
        if (ch === "{") braceDepth += 1;
        else if (ch === "}") braceDepth -= 1;
      }
      if (braceDepth <= 0) {
        currentModel = null;
        braceDepth = 0;
        pendingDocs = [];
        continue;
      }
      const fieldMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+[A-Za-z_]/.exec(trimmed);
      if (fieldMatch && pendingDocs.length > 0) {
        const parsed = parseI18nTag(pendingDocs.join(" "));
        if (parsed.zhCN || parsed.enUS) {
          fieldI18n.set(`${currentModel}.${fieldMatch[1]!}`, parsed);
        }
      }
      if (!trimmed.startsWith("//")) pendingDocs = [];
    } else if (trimmed.length > 0 && !trimmed.startsWith("//")) {
      pendingDocs = [];
    }
  }

  return { modelI18n, fieldI18n };
}

const DEFAULT_ZH_FIELD_GLOSSARY: Readonly<Record<string, string>> = {
  id: "主键 ID",
  tenantId: "租户 ID",
  ownerId: "负责人 ID",
  title: "标题",
  name: "名称",
  status: "状态",
  state: "状态",
  amount: "金额",
  version: "版本号",
  createdAt: "创建时间",
  updatedAt: "更新时间",
  deletedAt: "删除时间",
  description: "描述",
  note: "备注",
  email: "电子邮箱",
  phone: "联系电话",
};

const DEFAULT_ZH_ENUM_GLOSSARY: Readonly<Record<string, string>> = {
  draft: "草稿",
  submitted: "已提交",
  pending: "待处理",
  review: "审核中",
  approved: "已批准",
  rejected: "已驳回",
  active: "启用中",
  closed: "已关闭",
  completed: "已完成",
  cancelled: "已取消",
  archived: "已归档",
};

/**
 * Generates `generated/i18n.ts` containing zero-missing-key `zh-CN` and `en-US` dictionaries
 * covering models, fields, enum values, commands, and `STANDARD_GOVERNANCE_ERRORS`.
 */
export function generateI18nCatalogFromCatalog(
  catalog: DataCatalogDocument,
  zmodelSource?: string,
  graph?: ApplicationGraph,
): string {
  const { modelI18n, fieldI18n } = extractZModelI18nOverrides(zmodelSource);
  const zh: Record<string, string> = {
    "error.unauthorized": "身份未认证或会话已过期",
    "error.forbidden": "无权执行当前操作",
    "error.not_found": "目标记录不存在或已被隔离",
    "error.conflict": "并发版本冲突或幂等键冲突",
    "error.validation_failed": "输入参数校验未通过",
    "error.precondition_failed": "业务前置状态条件不满足",
    "error.rate_limited": "请求过于频繁，请稍后重试",
    "error.internal_error": "系统内部处理异常",
  };
  const en: Record<string, string> = {
    "error.unauthorized": "Authentication required or session expired",
    "error.forbidden": "Insufficient permissions for this operation",
    "error.not_found": "Requested record was not found",
    "error.conflict": "Optimistic concurrency or idempotency conflict",
    "error.validation_failed": "Request validation failed",
    "error.precondition_failed": "State transition precondition not met",
    "error.rate_limited": "Rate limit exceeded, please retry later",
    "error.internal_error": "Internal server error",
  };

  for (const enDef of catalog.enums) {
    for (const val of enDef.values) {
      const k = `enum.${enDef.name}.${val.value}`;
      en[k] = humanizeIdent(val.value);
      zh[k] = DEFAULT_ZH_ENUM_GLOSSARY[val.value] ?? humanizeIdent(val.value);
    }
  }

  for (const model of catalog.models) {
    if (model.ignored) continue;
    const mOver = modelI18n.get(model.name);
    const mKey = `model.${model.name}.label`;
    en[mKey] = mOver?.enUS ?? humanizeIdent(model.name);
    zh[mKey] = mOver?.zhCN ?? mOver?.enUS ?? humanizeIdent(model.name);

    for (const field of model.fields) {
      if (field.ignored || field.kind === "relation") continue;
      const fOver = fieldI18n.get(`${model.name}.${field.name}`);
      const fKey = `model.${model.name}.field.${field.name}`;
      const defaultEn = humanizeIdent(field.name);
      en[fKey] = fOver?.enUS ?? defaultEn;
      zh[fKey] = fOver?.zhCN ?? DEFAULT_ZH_FIELD_GLOSSARY[field.name] ?? defaultEn;
    }
  }

  if (graph) {
    for (const mod of graph.modules) {
      for (const cmd of mod.commands) {
        const cKey = `command.${cmd.name}.label`;
        en[cKey] = humanizeIdent(cmd.name);
        zh[cKey] = humanizeIdent(cmd.name);
      }
    }
  }

  return [
    "// GENERATED BY @supacloud/compiler — DO NOT EDIT MANUALLY",
    "",
    "export type SupportedLocale = \"zh-CN\" | \"en-US\";",
    "",
    "export const GENERATED_I18N_MESSAGES: Readonly<Record<SupportedLocale, Readonly<Record<string, string>>>> = {",
    `  "zh-CN": ${JSON.stringify(zh, null, 2).replace(/\n/g, "\n  ")},`,
    `  "en-US": ${JSON.stringify(en, null, 2).replace(/\n/g, "\n  ")},`,
    "};",
    "",
    "export function tGenerated(locale: SupportedLocale, key: string, fallback?: string): string {",
    "  return GENERATED_I18N_MESSAGES[locale][key] ?? GENERATED_I18N_MESSAGES[\"en-US\"][key] ?? fallback ?? key;",
    "}",
    "",
  ].join("\n");
}

// ============================================================================
// 7. Domain Model -> Office (`xlsx` / `docx`) Import/Export Contracts (`generated/office-contracts.ts`)
// ============================================================================

function extractPiiAndHiddenFieldsFromZModel(zmodelSource?: string): {
  readonly piiFields: ReadonlySet<string>;
  readonly hiddenFields: ReadonlySet<string>;
} {
  const piiFields = new Set<string>();
  const hiddenFields = new Set<string>();
  if (!zmodelSource) return { piiFields, hiddenFields };

  const lines = zmodelSource.split(/\r?\n/);
  let currentModel: string | null = null;
  let braceDepth = 0;
  let pendingDocs: string[] = [];

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (trimmed.startsWith("///")) {
      pendingDocs.push(trimmed.slice(3).trim());
      continue;
    }
    const header = /^model\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/.exec(trimmed);
    if (header && braceDepth === 0) {
      currentModel = header[1]!;
      braceDepth = 1;
      pendingDocs = [];
      continue;
    }
    if (currentModel) {
      for (const ch of trimmed) {
        if (ch === "{") braceDepth += 1;
        else if (ch === "}") braceDepth -= 1;
      }
      if (braceDepth <= 0) {
        currentModel = null;
        braceDepth = 0;
        pendingDocs = [];
        continue;
      }
      const fieldMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+[A-Za-z_]/.exec(trimmed);
      if (fieldMatch && pendingDocs.length > 0) {
        const joined = pendingDocs.join(" ");
        const key = `${currentModel}.${fieldMatch[1]!}`;
        if (/@pii(?:\.|\(|\b)/.test(joined)) piiFields.add(key);
        if (/@ui\.hidden\b/.test(joined)) hiddenFields.add(key);
      }
      if (!trimmed.startsWith("//")) pendingDocs = [];
    }
  }
  return { piiFields, hiddenFields };
}

/**
 * Generates `generated/office-contracts.ts` providing PII-aware Excel (`xlsx`) import/export
 * sheet definitions, strict row validators, and Word (`docx`) OpenXML placeholder tokens.
 */
export function generateOfficeContractsFromCatalog(
  catalog: DataCatalogDocument,
  zmodelSource?: string,
): string {
  const orderedModels: readonly CatalogModel[] = topoSortCatalogModels(catalog, zmodelSource);
  const enumMap = new Map(catalog.enums.map((e) => [e.name, e.values.map((v) => v.value)]));
  const { piiFields, hiddenFields } = extractPiiAndHiddenFieldsFromZModel(zmodelSource);

  const lines: string[] = [
    "// GENERATED BY @supacloud/compiler — DO NOT EDIT MANUALLY",
    "",
    "export type OfficeCellDataType = \"string\" | \"number\" | \"boolean\" | \"datetime\" | \"enum\" | \"json\";",
    "",
    "export interface OfficeExcelColumnSpec {",
    "  readonly fieldName: string;",
    "  readonly columnName: string;",
    "  readonly header: string;",
    "  readonly dataType: OfficeCellDataType;",
    "  readonly required: boolean;",
    "  readonly exportable: boolean;",
    "  readonly piiRedacted: boolean;",
    "  readonly enumValues?: readonly string[];",
    "}",
    "",
    "export interface OfficeSheetContractSpec {",
    "  readonly modelName: string;",
    "  readonly table: string;",
    "  readonly sheetName: string;",
    "  readonly columns: readonly OfficeExcelColumnSpec[];",
    "  readonly docxTemplateTokens: readonly string[];",
    "}",
    "",
    "export interface OfficeRowValidationIssue {",
    "  readonly rowIndex: number;",
    "  readonly fieldName: string;",
    "  readonly message: string;",
    "}",
    "",
    "export const GENERATED_OFFICE_CONTRACTS: Readonly<Record<string, OfficeSheetContractSpec>> = {",
  ];

  for (const model of orderedModels) {
    const scalarFields = model.fields.filter(
      (f) => !f.ignored && (f.kind === "scalar" || f.kind === "enum"),
    );
    const colSpecs: string[] = [];
    const tokens: string[] = [];

    for (const field of scalarFields) {
      const fKey = `${model.name}.${field.name}`;
      const isPii = piiFields.has(fKey);
      const isHidden = hiddenFields.has(fKey) || field.name === "tenantId" || field.column === "tenant_id";
      const exportable = !isPii && !isHidden;
      if (exportable) {
        tokens.push(`{{${field.name}}}`);
      }
      let dataType = "string";
      if (field.kind === "enum") dataType = "enum";
      else if (field.typeName === "Int" || field.typeName === "Float" || field.typeName === "Decimal") dataType = "number";
      else if (field.typeName === "Boolean") dataType = "boolean";
      else if (field.typeName === "DateTime") dataType = "datetime";
      else if (field.typeName === "Json") dataType = "json";

      const isAuto = field.id || field.name === "tenantId" || field.name === "createdAt" || field.name === "updatedAt" || field.name === "version";
      const enumVals = field.kind === "enum" ? (enumMap.get(field.typeName) ?? []) : undefined;

      colSpecs.push(
        `      { fieldName: ${JSON.stringify(field.name)}, columnName: ${JSON.stringify(field.column)}, header: ${JSON.stringify(humanizeIdent(field.name))}, dataType: ${JSON.stringify(dataType)}, required: ${!field.optional && !isAuto}, exportable: ${exportable}, piiRedacted: ${isPii}${enumVals ? `, enumValues: [${enumVals.map((v) => JSON.stringify(v)).join(", ")}]` : ""} },`,
      );
    }

    lines.push(
      `  ${JSON.stringify(model.table)}: {`,
      `    modelName: ${JSON.stringify(model.name)},`,
      `    table: ${JSON.stringify(model.table)},`,
      `    sheetName: ${JSON.stringify(humanizeIdent(model.name).slice(0, 31))},`,
      `    columns: [`,
      ...colSpecs,
      `    ],`,
      `    docxTemplateTokens: [${tokens.map((t) => JSON.stringify(t)).join(", ")}],`,
      `  },`,
    );
  }

  lines.push(
    "};",
    "",
    "export function sanitizeRowsForOfficeExport(",
    "  table: string,",
    "  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,",
    "): Array<Record<string, unknown>> {",
    "  const spec = GENERATED_OFFICE_CONTRACTS[table];",
    "  if (!spec) return [];",
    "  const exportCols = spec.columns.filter((c) => c.exportable);",
    "  return rows.map((row) => {",
    "    const clean: Record<string, unknown> = {};",
    "    for (const col of exportCols) {",
    "      clean[col.header] = row[col.fieldName] ?? row[col.columnName] ?? null;",
    "    }",
    "    return clean;",
    "  });",
    "}",
    "",
    "export function validateOfficeImportRows(",
    "  table: string,",
    "  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,",
    "): { readonly validRows: ReadonlyArray<Record<string, unknown>>; readonly issues: readonly OfficeRowValidationIssue[] } {",
    "  const spec = GENERATED_OFFICE_CONTRACTS[table];",
    "  if (!spec) {",
    "    return { validRows: [], issues: [{ rowIndex: 0, fieldName: \"_table\", message: `Unknown office sheet table: ${table}` }] };",
    "  }",
    "  const validRows: Array<Record<string, unknown>> = [];",
    "  const issues: OfficeRowValidationIssue[] = [];",
    "  for (let i = 0; i < rows.length; i += 1) {",
    "    const raw = rows[i]!;",
    "    const parsed: Record<string, unknown> = {};",
    "    let rowOk = true;",
    "    for (const col of spec.columns) {",
    "      const cell = raw[col.fieldName] ?? raw[col.header] ?? raw[col.columnName];",
    "      if (cell === undefined || cell === null || cell === \"\") {",
    "        if (col.required) {",
    "          issues.push({ rowIndex: i, fieldName: col.fieldName, message: `${col.header} is required` });",
    "          rowOk = false;",
    "        }",
    "        continue;",
    "      }",
    "      if (col.dataType === \"number\") {",
    "        const num = typeof cell === \"number\" ? cell : Number(cell);",
    "        if (!Number.isFinite(num)) {",
    "          issues.push({ rowIndex: i, fieldName: col.fieldName, message: `${col.header} must be a finite number` });",
    "          rowOk = false;",
    "          continue;",
    "        }",
    "        parsed[col.fieldName] = num;",
    "      } else if (col.dataType === \"enum\" && col.enumValues) {",
    "        const str = String(cell).trim();",
    "        if (!col.enumValues.includes(str)) {",
    "          issues.push({ rowIndex: i, fieldName: col.fieldName, message: `${col.header} must be one of: ${col.enumValues.join(\", \")}` });",
    "          rowOk = false;",
    "          continue;",
    "        }",
    "        parsed[col.fieldName] = str;",
    "      } else if (col.dataType === \"boolean\") {",
    "        parsed[col.fieldName] = cell === true || String(cell).toLowerCase() === \"true\" || String(cell) === \"1\";",
    "      } else {",
    "        parsed[col.fieldName] = String(cell);",
    "      }",
    "    }",
    "    if (rowOk) validRows.push(parsed);",
    "  }",
    "  return { validRows, issues };",
    "}",
    "",
  );

  return lines.join("\n");
}
