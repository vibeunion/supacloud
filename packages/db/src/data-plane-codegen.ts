/**
 * Declarative non-table data-plane SQL generators for SupaCloud Vibecoding:
 * 1. `emitStorageBucketRls`: `storage.objects` path-template RLS (`InitPlan`-hoisted JWT claims)
 * 2. `emitRealtimeProjection`: `supabase_realtime` publication + `REPLICA IDENTITY FULL` + `realtime.messages` topic RLS
 * 3. `emitModelTriggers`: ZModel `@updatedAt`, optimistic-lock `version`, and immutable `supacloud:audit` triggers
 * 4. `diffDataPlaneDdlArtifacts`: deterministic forward incremental differ against historical migration SQL
 */

import {
  combinePolicyRls,
  PolicyRlsError,
  type EmittedPolicyRls,
  type PolicySqlCommand,
  type ProjectedPolicySpec,
} from "./policy-rls";

export type StorageBucketOperation = "select" | "insert" | "update" | "delete";
export type StorageClientRole = "anon" | "authenticated";

export interface StorageBucketPolicyRule {
  readonly name?: string;
  /**
   * Path template matched against `storage.objects."name"`, e.g.:
   * - `"{auth.tenantId}/*"`
   * - `"{auth.tenantId}/{auth.id}/*"`
   * - `"public/*"`
   * - `"*"`
   */
  readonly pathPattern?: string;
  readonly operations: readonly StorageBucketOperation[];
  readonly roles?: readonly StorageClientRole[];
  /** Enforces `"owner_id" = (SELECT (auth.jwt() ->> 'sub'))` for `authenticated`. */
  readonly requireOwner?: boolean;
}

export interface DeclarativeStorageBucketSpec {
  readonly id: string;
  readonly public?: boolean;
  readonly fileSizeLimit?: number;
  readonly allowedMimeTypes?: readonly string[];
  /** Shorthand path template applied to default bucket rules. */
  readonly pathPattern?: string;
  readonly rls?: {
    readonly pathPattern?: string;
    readonly requireOwner?: boolean;
    readonly rules?: readonly StorageBucketPolicyRule[];
  };
}

export interface EmitStorageBucketRlsOptions {
  /** Also emit idempotent `INSERT INTO "storage"."buckets" ... ON CONFLICT ("id") DO UPDATE` seeds. */
  readonly emitBucketSeeds?: boolean;
}

export interface DataPlaneDdlArtifact {
  readonly id: string;
  readonly kind:
    | "storage_bucket_seed"
    | "realtime_publication"
    | "replica_identity"
    | "audit_table"
    | "trigger"
    | "hybrid_search"
    | "outbox"
    | "soft_delete"
    | "rebac";
  readonly targetTable: string;
  readonly signature: string;
  readonly statements: readonly string[];
  readonly sql: string;
}

export type OutboxEventKind = "insert" | "update" | "delete";

export interface OutboxModelSpec {
  readonly modelName: string;
  readonly schema: string;
  readonly table: string;
  readonly queueName: string;
  readonly events: readonly OutboxEventKind[];
  readonly piiColumns: readonly string[];
}

export interface EmittedOutboxProjection {
  readonly ddlArtifacts: readonly DataPlaneDdlArtifact[];
  readonly models: readonly OutboxModelSpec[];
}

export interface SoftDeleteModelSpec {
  readonly modelName: string;
  readonly schema: string;
  readonly table: string;
  readonly fieldName: string;
  readonly columnName: string;
  readonly pkColumn: string;
  readonly softDeleteRpc: string;
  readonly restoreRpc: string;
}

export interface EmittedSoftDeleteProjection {
  readonly ddlArtifacts: readonly DataPlaneDdlArtifact[];
  readonly models: readonly SoftDeleteModelSpec[];
}

export interface ParsedFsmTransitionMap {
  readonly modelName: string;
  readonly schema: string;
  readonly table: string;
  readonly fieldName: string;
  readonly columnName: string;
  readonly transitions: Readonly<Record<string, readonly string[]>>;
}

export interface HybridSearchModelSpec {
  readonly modelName: string;
  readonly schema: string;
  readonly table: string;
  readonly pkColumn: string;
  readonly textColumns: readonly string[];
  readonly embeddingColumn: string;
  readonly searchTextColumn: string;
  readonly dimensions: number;
  readonly ftsConfig: string;
  readonly rpcName: string;
}

export interface EmittedHybridSearchProjection {
  readonly ddlArtifacts: readonly DataPlaneDdlArtifact[];
  readonly models: readonly HybridSearchModelSpec[];
}

export interface EmittedStorageBucketRls {
  readonly policies: EmittedPolicyRls;
  readonly ddlArtifacts: readonly DataPlaneDdlArtifact[];
}

export interface EmittedRealtimeProjection {
  readonly channelPolicies: EmittedPolicyRls;
  readonly ddlArtifacts: readonly DataPlaneDdlArtifact[];
  readonly publicationTables: readonly string[];
}

export interface EmitModelTriggersOptions {
  /** Automatically attach monotonic optimistic-lock trigger to `version Int` fields even without `@@meta("supacloud:optimisticLock")`. */
  readonly autoOptimisticLock?: boolean;
}

export interface EmittedModelTriggers {
  readonly ddlArtifacts: readonly DataPlaneDdlArtifact[];
  readonly updatedAtTables: readonly string[];
  readonly optimisticLockTables: readonly string[];
  readonly auditedTables: readonly string[];
  readonly fsmTables: readonly string[];
}

export interface DataPlaneDdlDiffResult {
  readonly hasChanges: boolean;
  readonly addedArtifactIds: readonly string[];
  readonly updatedArtifactIds: readonly string[];
  readonly statements: readonly string[];
  readonly sql: string;
}

const BUCKET_ID_RE = /^(?!\.+$)[A-Za-z0-9._-]{1,100}$/;
const IDENT_SAFE_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** pgvector refuses an HNSW index above this dimension count. */
const HNSW_MAX_DIMENSIONS = 2000;

function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function escapeSqlLiteral(value: string): string {
  return value.replaceAll("'", "''");
}

function sanitizeSlug(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  return cleaned || "rule";
}

function resolveJwtClaimExpr(rawClaim: string, role: StorageClientRole, contextLabel: string): {
  readonly expr: string;
  readonly nonNullExpr: string;
} {
  if (role === "anon") {
    throw new PolicyRlsError(
      `Role "anon" cannot reference dynamic auth claim "{${rawClaim}}" in ${contextLabel}`,
    );
  }
  const normalized = rawClaim.startsWith("auth.") ? rawClaim.slice("auth.".length) : rawClaim;
  if (!IDENT_SAFE_RE.test(normalized)) {
    throw new PolicyRlsError(`Invalid auth claim identifier "${rawClaim}" in ${contextLabel}`);
  }
  if (normalized === "id" || normalized === "uid" || normalized === "sub") {
    const expr = `COALESCE((SELECT (auth.jwt() ->> 'sub')), (SELECT (auth.jwt() ->> 'id')))`;
    return { expr, nonNullExpr: `(${expr} IS NOT NULL)` };
  }
  const expr = `(SELECT (auth.jwt() ->> '${escapeSqlLiteral(normalized)}'))`;
  return { expr, nonNullExpr: `(${expr} IS NOT NULL)` };
}

/**
 * Compiles a slash-delimited object path pattern (e.g. `"{auth.tenantId}/{auth.id}/*"`)
 * into deterministic, `IMMUTABLE` PostgreSQL predicates over `"name"`.
 */
export function compileStoragePathPredicate(
  patternRaw: string | undefined,
  role: StorageClientRole,
  bucketId: string,
): string[] {
  const pattern = (patternRaw ?? "*").trim().replace(/^\/+/, "");
  const predicates: string[] = [
    `NOT ("name" LIKE '%..%')`,
    `("name" <> '')`,
  ];
  if (!pattern || pattern === "*" || pattern === "**") {
    return predicates;
  }

  const segments = pattern.split("/").filter((seg) => seg.length > 0);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const idx = i + 1;
    const isLast = i === segments.length - 1;
    if (seg === "**") {
      if (!isLast) {
        throw new PolicyRlsError(`Wildcard "**" must appear only as the final path segment in bucket "${bucketId}"`);
      }
      predicates.push(`(split_part("name", '/', ${idx}) <> '')`);
      break;
    }
    if (seg === "*") {
      predicates.push(`(split_part("name", '/', ${idx}) <> '')`);
      continue;
    }
    const placeholder = /^\{([^{}]+)\}$/.exec(seg);
    if (placeholder) {
      const claim = resolveJwtClaimExpr(placeholder[1]!, role, `storage bucket "${bucketId}" pathPattern`);
      predicates.push(claim.nonNullExpr);
      predicates.push(`(split_part("name", '/', ${idx}) = ${claim.expr})`);
      continue;
    }
    if (seg.includes("{") || seg.includes("}")) {
      throw new PolicyRlsError(
        `Unsupported partial placeholder segment "${seg}" in bucket "${bucketId}" (use full segment "{auth.claim}")`,
      );
    }
    predicates.push(`(split_part("name", '/', ${idx}) = '${escapeSqlLiteral(seg)}')`);
    if (isLast) {
      predicates.push(`(split_part("name", '/', ${idx + 1}) = '')`);
    }
  }
  return predicates;
}

function defaultRulesForBucket(bucket: DeclarativeStorageBucketSpec): readonly StorageBucketPolicyRule[] {
  if (bucket.rls?.rules && bucket.rls.rules.length > 0) {
    return bucket.rls.rules;
  }
  const pathPattern = bucket.rls?.pathPattern ?? bucket.pathPattern;
  const requireOwner = bucket.rls?.requireOwner ?? false;
  if (!pathPattern && !requireOwner && bucket.public !== true) {
    return [];
  }
  const rules: StorageBucketPolicyRule[] = [];
  if (pathPattern || requireOwner) {
    rules.push({
      name: "auth_rw",
      ...(pathPattern !== undefined ? { pathPattern } : {}),
      operations: ["select", "insert", "update", "delete"],
      roles: ["authenticated"],
      requireOwner,
    });
  }
  if (bucket.public === true) {
    const anonSafePattern = pathPattern && !pathPattern.includes("{") ? pathPattern : "*";
    rules.push({
      name: "public_read",
      pathPattern: anonSafePattern,
      operations: ["select"],
      roles: ["anon", ...(pathPattern || requireOwner ? [] : (["authenticated"] as const))],
    });
  }
  return rules;
}

/**
 * Projects declarative `storage.buckets` path rules into `storage.objects` RLS policies
 * (and optional idempotent `storage.buckets` upsert DDL).
 */
export function emitStorageBucketRls(
  buckets: readonly DeclarativeStorageBucketSpec[],
  options: EmitStorageBucketRlsOptions = {},
): EmittedStorageBucketRls {
  const statements: string[] = [];
  const policies: ProjectedPolicySpec[] = [];
  const rolesUsed = new Set<string>();
  const ddlArtifacts: DataPlaneDdlArtifact[] = [];
  let emittedEnableRls = false;

  for (const bucket of buckets) {
    if (!BUCKET_ID_RE.test(bucket.id)) {
      throw new PolicyRlsError(`Invalid storage bucket id "${bucket.id}"`);
    }

    if (options.emitBucketSeeds) {
      const isPublic = bucket.public === true ? "true" : "false";
      const sizeSql = typeof bucket.fileSizeLimit === "number" && Number.isFinite(bucket.fileSizeLimit)
        ? String(Math.trunc(bucket.fileSizeLimit))
        : "NULL";
      const mimeSql = bucket.allowedMimeTypes && bucket.allowedMimeTypes.length > 0
        ? `ARRAY[${bucket.allowedMimeTypes.map((m) => `'${escapeSqlLiteral(m)}'`).join(", ")}]::text[]`
        : "NULL";
      const seedStmt =
        `INSERT INTO "storage"."buckets" ("id", "name", "public", "file_size_limit", "allowed_mime_types") `
        + `VALUES ('${escapeSqlLiteral(bucket.id)}', '${escapeSqlLiteral(bucket.id)}', ${isPublic}, ${sizeSql}, ${mimeSql}) `
        + `ON CONFLICT ("id") DO UPDATE SET "public" = EXCLUDED."public", `
        + `"file_size_limit" = EXCLUDED."file_size_limit", "allowed_mime_types" = EXCLUDED."allowed_mime_types";`;
      ddlArtifacts.push({
        id: `storage_bucket_seed:${bucket.id}`,
        kind: "storage_bucket_seed",
        targetTable: "storage.buckets",
        signature: `${bucket.id}|${isPublic}|${sizeSql}|${mimeSql}`,
        statements: [seedStmt],
        sql: `${seedStmt}\n`,
      });
    }

    const rules = defaultRulesForBucket(bucket);
    if (rules.length === 0) continue;

    if (!emittedEnableRls) {
      statements.push(`ALTER TABLE "storage"."objects" ENABLE ROW LEVEL SECURITY;`);
      emittedEnableRls = true;
    }

    const bucketSlug = sanitizeSlug(bucket.id);
    for (let rIdx = 0; rIdx < rules.length; rIdx += 1) {
      const rule = rules[rIdx]!;
      const ruleSlug = sanitizeSlug(rule.name ?? `r${rIdx + 1}`);
      const roles: readonly StorageClientRole[] = rule.roles && rule.roles.length > 0
        ? rule.roles
        : ["authenticated"];

      for (const role of roles) {
        rolesUsed.add(role);
        const clauses: string[] = [`("bucket_id" = '${escapeSqlLiteral(bucket.id)}')`];
        if (role === "authenticated") {
          clauses.push(`(((SELECT auth.jwt()) IS NOT NULL))`);
        }
        clauses.push(...compileStoragePathPredicate(rule.pathPattern ?? bucket.rls?.pathPattern ?? bucket.pathPattern, role, bucket.id));
        if (rule.requireOwner) {
          const ownerClaim = resolveJwtClaimExpr("auth.sub", role, `storage bucket "${bucket.id}" requireOwner`);
          clauses.push(ownerClaim.nonNullExpr);
          clauses.push(`("owner_id" = ${ownerClaim.expr})`);
        }
        const predicate = clauses.join(" AND ");

        for (const op of rule.operations) {
          const policyName = `supacloud_storage_${bucketSlug}_${ruleSlug}_${role}_${op}`.slice(0, 63);
          const cmdUpper = op.toUpperCase();
          statements.push(`DROP POLICY IF EXISTS ${quoteIdent(policyName)} ON "storage"."objects";`);
          if (op === "select" || op === "delete") {
            statements.push(
              `CREATE POLICY ${quoteIdent(policyName)} ON "storage"."objects" AS PERMISSIVE FOR ${cmdUpper} TO ${quoteIdent(role)} USING (${predicate});`,
            );
            policies.push({
              schema: "storage",
              table: "objects",
              name: policyName,
              command: op as PolicySqlCommand,
              role,
              permissive: true,
              usingExpr: predicate,
            });
          } else if (op === "insert") {
            statements.push(
              `CREATE POLICY ${quoteIdent(policyName)} ON "storage"."objects" AS PERMISSIVE FOR INSERT TO ${quoteIdent(role)} WITH CHECK (${predicate});`,
            );
            policies.push({
              schema: "storage",
              table: "objects",
              name: policyName,
              command: "insert",
              role,
              permissive: true,
              checkExpr: predicate,
            });
          } else {
            statements.push(
              `CREATE POLICY ${quoteIdent(policyName)} ON "storage"."objects" AS PERMISSIVE FOR UPDATE TO ${quoteIdent(role)} USING (${predicate}) WITH CHECK (${predicate});`,
            );
            policies.push({
              schema: "storage",
              table: "objects",
              name: policyName,
              command: "update",
              role,
              permissive: true,
              usingExpr: predicate,
              checkExpr: predicate,
            });
          }
        }
      }
    }
  }

  const orderedRoles = [...rolesUsed].sort();
  return {
    policies: {
      role: orderedRoles[0] ?? "authenticated",
      roles: orderedRoles.length > 0 ? orderedRoles : ["authenticated"],
      forceRls: false,
      customSqlTables: [],
      policies,
      columnDenies: [],
      statements,
      sql: statements.length > 0 ? `${statements.join("\n")}\n` : "",
    },
    ddlArtifacts,
  };
}

interface ParsedZModelModelMeta {
  readonly modelName: string;
  readonly schema: string;
  readonly table: string;
  readonly ignored: boolean;
  readonly pkColumns: readonly string[];
  readonly fieldToColumn: ReadonlyMap<string, string>;
  readonly tenantColumn?: string;
  readonly updatedAtColumns: readonly string[];
  readonly versionColumns: readonly string[];
  readonly piiColumns: readonly string[];
  readonly metas: ReadonlyMap<string, readonly string[]>;
}

function stripNonDocComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^/])\/\/(?!\/)[^\n]*/gm, "$1");
}

function parseZModelModelsForDataPlane(zmodelSource: string): readonly ParsedZModelModelMeta[] {
  const clean = stripNonDocComments(zmodelSource);
  const results: ParsedZModelModelMeta[] = [];
  const modelRe = /\bmodel\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{/g;

  for (const match of clean.matchAll(modelRe)) {
    const modelName = match[1]!;
    const openBrace = match.index + match[0].length - 1;
    let depth = 0;
    let closeBrace = -1;
    let quote: '"' | "'" | undefined;
    for (let i = openBrace; i < clean.length; i += 1) {
      const ch = clean[i]!;
      if (quote) {
        if (ch === "\\" && i + 1 < clean.length) {
          i += 1;
          continue;
        }
        if (ch === quote) quote = undefined;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          closeBrace = i;
          break;
        }
      }
    }
    if (closeBrace < 0) continue;
    const body = clean.slice(openBrace + 1, closeBrace);

    let schema = "public";
    let table = modelName;
    let ignored = false;
    const pkFieldNames: string[] = [];
    const fieldToColumn = new Map<string, string>();
    const updatedAtColumns: string[] = [];
    const versionColumns: string[] = [];
    const piiColumns: string[] = [];
    const metas = new Map<string, string[]>();
    let pendingFieldDocs: string[] = [];

    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      if (line.startsWith("///")) {
        pendingFieldDocs.push(line.slice(3).trim());
        continue;
      }

      if (/^@@ignore\b/.test(line)) {
        ignored = true;
        pendingFieldDocs = [];
        continue;
      }
      const schemaMatch = /^@@schema\(\s*"([^"]+)"\s*\)/.exec(line);
      if (schemaMatch) {
        schema = schemaMatch[1]!;
        pendingFieldDocs = [];
        continue;
      }
      const mapMatch = /^@@map\(\s*"([^"]+)"\s*\)/.exec(line);
      if (mapMatch) {
        table = mapMatch[1]!;
        pendingFieldDocs = [];
        continue;
      }
      const compoundIdMatch = /^@@id\(\s*\[([^\]]+)\]\s*\)/.exec(line);
      if (compoundIdMatch) {
        for (const token of compoundIdMatch[1]!.split(",")) {
          const trimmed = token.trim();
          if (trimmed) pkFieldNames.push(trimmed);
        }
        pendingFieldDocs = [];
        continue;
      }
      const metaMatch = /^@@meta\(\s*"([^"]+)"\s*,\s*"((?:[^"\\]|\\.)*)"\s*\)/.exec(line);
      if (metaMatch) {
        const key = metaMatch[1]!;
        const val = metaMatch[2]!.replace(/\\(["\\])/g, "$1");
        const list = metas.get(key) ?? [];
        list.push(val);
        metas.set(key, list);
        pendingFieldDocs = [];
        continue;
      }
      if (line.startsWith("@@")) {
        pendingFieldDocs = [];
        continue;
      }

      const fieldMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(\[\]|\?)?(?:\s+(.*))?$/.exec(line);
      if (!fieldMatch) {
        pendingFieldDocs = [];
        continue;
      }
      const fieldName = fieldMatch[1]!;
      const fieldType = fieldMatch[2]!;
      const modifiers = fieldMatch[3] ?? "";
      const attrs = fieldMatch[4] ?? "";
      const docText = pendingFieldDocs.join(" ");
      pendingFieldDocs = [];
      if (/@ignore\b/.test(attrs) || /@relation\b/.test(attrs)) continue;

      const colMap = /@map\(\s*"([^"]+)"\s*\)/.exec(attrs);
      const colName = colMap?.[1] ?? fieldName;
      fieldToColumn.set(fieldName, colName);

      if (/@pii(?:\.|\(|\b)/.test(docText) && !piiColumns.includes(colName)) {
        piiColumns.push(colName);
      }
      if (/@id\b/.test(attrs)) {
        pkFieldNames.push(fieldName);
      }
      if (/@updatedAt\b/.test(attrs)) {
        updatedAtColumns.push(colName);
      }
      if (fieldType === "Int" && !modifiers.includes("[") && (fieldName === "version" || colName === "version")) {
        versionColumns.push(colName);
      }
    }

    const pkColumns = pkFieldNames
      .map((f) => fieldToColumn.get(f) ?? f)
      .filter((col, idx, arr) => arr.indexOf(col) === idx);
    if (pkColumns.length === 0 && fieldToColumn.has("id")) {
      pkColumns.push(fieldToColumn.get("id")!);
    }
    const tenantColumn = fieldToColumn.get("tenantId")
      ?? ([...fieldToColumn.values()].includes("tenant_id") ? "tenant_id" : undefined);

    results.push({
      modelName,
      schema,
      table,
      ignored,
      pkColumns,
      fieldToColumn,
      ...(tenantColumn !== undefined ? { tenantColumn } : {}),
      updatedAtColumns,
      versionColumns,
      piiColumns,
      metas,
    });
  }

  return results;
}

function parseSingleTransitionSpec(
  model: ParsedZModelModelMeta,
  rawSpec: string,
): ParsedFsmTransitionMap | null {
  const colonIdx = rawSpec.indexOf(":");
  if (colonIdx <= 0) {
    throw new PolicyRlsError(
      `Invalid @@meta("supacloud:transitions") on ${model.modelName}: expected "<field>: from->to1|to2, ..."`,
    );
  }
  const fieldName = rawSpec.slice(0, colonIdx).trim();
  const columnName = model.fieldToColumn.get(fieldName);
  if (!columnName) {
    throw new PolicyRlsError(
      `Unknown field "${fieldName}" in @@meta("supacloud:transitions") on model ${model.modelName}`,
    );
  }
  const rulesBody = rawSpec.slice(colonIdx + 1).trim();
  const transitions: Record<string, string[]> = {};
  for (const part of rulesBody.split(/[;,]/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const arrowMatch = /^([A-Za-z0-9_-]+)\s*->\s*([A-Za-z0-9_|\s-]+)$/.exec(trimmed);
    if (!arrowMatch) {
      throw new PolicyRlsError(
        `Invalid transition rule "${trimmed}" on ${model.modelName}.${fieldName} (expected "from->to1|to2")`,
      );
    }
    const fromState = arrowMatch[1]!.trim();
    const targets = arrowMatch[2]!
      .split("|")
      .map((s) => s.trim())
      .filter(Boolean);
    if (!fromState || targets.length === 0) continue;
    const existing = transitions[fromState] ?? [];
    for (const t of targets) {
      if (!existing.includes(t)) existing.push(t);
    }
    transitions[fromState] = existing;
  }
  if (Object.keys(transitions).length === 0) return null;
  return {
    modelName: model.modelName,
    schema: model.schema,
    table: model.table,
    fieldName,
    columnName,
    transitions,
  };
}

/**
 * Parses `@@meta("supacloud:transitions", "<field>: from->to1|to2, ...")` across ZModel models.
 */
export function parseZModelFsmTransitions(
  zmodelSource: string,
): ReadonlyMap<string, readonly ParsedFsmTransitionMap[]> {
  const models = parseZModelModelsForDataPlane(zmodelSource);
  const out = new Map<string, readonly ParsedFsmTransitionMap[]>();
  for (const model of models) {
    if (model.ignored) continue;
    const specs = model.metas.get("supacloud:transitions") ?? [];
    if (specs.length === 0) continue;
    const parsedList: ParsedFsmTransitionMap[] = [];
    for (const spec of specs) {
      const parsed = parseSingleTransitionSpec(model, spec);
      if (parsed) parsedList.push(parsed);
    }
    if (parsedList.length > 0) {
      out.set(model.modelName, parsedList);
    }
  }
  return out;
}

function compileRealtimeTopicPredicate(
  patternRaw: string,
  role: StorageClientRole,
  contextLabel: string,
): string {
  const pattern = patternRaw.trim();
  if (!pattern || pattern === "*") {
    return role === "authenticated" ? `(((SELECT auth.jwt()) IS NOT NULL))` : "TRUE";
  }
  const segments = pattern.split(":");
  const clauses: string[] = [];
  if (role === "authenticated") {
    clauses.push(`(((SELECT auth.jwt()) IS NOT NULL))`);
  }
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const idx = i + 1;
    const isLast = i === segments.length - 1;
    if (seg === "*") {
      clauses.push(`(split_part((SELECT realtime.topic()), ':', ${idx}) <> '')`);
      continue;
    }
    const placeholder = /^\{([^{}]+)\}$/.exec(seg);
    if (placeholder) {
      const claim = resolveJwtClaimExpr(placeholder[1]!, role, contextLabel);
      clauses.push(claim.nonNullExpr);
      clauses.push(`(split_part((SELECT realtime.topic()), ':', ${idx}) = ${claim.expr})`);
      continue;
    }
    clauses.push(`(split_part((SELECT realtime.topic()), ':', ${idx}) = '${escapeSqlLiteral(seg)}')`);
    if (isLast) {
      clauses.push(`(split_part((SELECT realtime.topic()), ':', ${idx + 1}) = '')`);
    }
  }
  return clauses.join(" AND ");
}

/**
 * Projects `@@meta("supacloud:realtime", "true" | "full")` into idempotent
 * `supabase_realtime` publication DDL and `@@meta("supacloud:realtimeChannel", "<topicPattern>")`
 * into `realtime.messages` RLS policies.
 */
export function emitRealtimeProjection(zmodelSource: string): EmittedRealtimeProjection {
  const models = parseZModelModelsForDataPlane(zmodelSource);
  const ddlArtifacts: DataPlaneDdlArtifact[] = [];
  const publicationTables: string[] = [];
  const policyGroups: EmittedPolicyRls[] = [];

  for (const model of models) {
    if (model.ignored) continue;
    const qualified = `${model.schema}.${model.table}`;
    const quotedTable = `${quoteIdent(model.schema)}.${quoteIdent(model.table)}`;
    const rtValues = model.metas.get("supacloud:realtime") ?? [];
    const replicaMeta = model.metas.get("supacloud:replicaIdentity") ?? [];
    const rtMode = rtValues[0]?.trim().toLowerCase();

    if (rtMode === "true" || rtMode === "postgres_changes" || rtMode === "full") {
      publicationTables.push(qualified);
      const pubStmt = [
        `DO $supacloud_rt$`,
        `BEGIN`,
        `  IF EXISTS (SELECT 1 FROM pg_catalog.pg_publication WHERE pubname = 'supabase_realtime')`,
        `     AND NOT EXISTS (`,
        `       SELECT 1 FROM pg_catalog.pg_publication_tables`,
        `       WHERE pubname = 'supabase_realtime' AND schemaname = '${escapeSqlLiteral(model.schema)}' AND tablename = '${escapeSqlLiteral(model.table)}'`,
        `     ) THEN`,
        `    ALTER PUBLICATION "supabase_realtime" ADD TABLE ${quotedTable};`,
        `  END IF;`,
        `END $supacloud_rt$;`,
      ].join("\n");
      ddlArtifacts.push({
        id: `realtime_publication:${qualified}`,
        kind: "realtime_publication",
        targetTable: qualified,
        signature: `pub:supabase_realtime:${qualified}`,
        statements: [pubStmt],
        sql: `${pubStmt}\n`,
      });
    }

    if (rtMode === "full" || replicaMeta.some((v) => v.trim().toLowerCase() === "full")) {
      const repStmt = `ALTER TABLE ${quotedTable} REPLICA IDENTITY FULL;`;
      ddlArtifacts.push({
        id: `replica_identity:${qualified}`,
        kind: "replica_identity",
        targetTable: qualified,
        signature: `replica_identity:full:${qualified}`,
        statements: [repStmt],
        sql: `${repStmt}\n`,
      });
    }

    const channels = model.metas.get("supacloud:realtimeChannel") ?? [];
    if (channels.length > 0) {
      const stmts: string[] = [`ALTER TABLE "realtime"."messages" ENABLE ROW LEVEL SECURITY;`];
      const specs: ProjectedPolicySpec[] = [];
      const tableSlug = sanitizeSlug(model.table);
      for (let cIdx = 0; cIdx < channels.length; cIdx += 1) {
        const rawSpec = channels[cIdx]!;
        // Optional prefix "readonly:<pattern>" vs default read+write ("select,insert")
        const isReadOnly = rawSpec.startsWith("readonly:");
        const pattern = isReadOnly ? rawSpec.slice("readonly:".length).trim() : rawSpec.trim();
        const role: StorageClientRole = !pattern.includes("{") && rawSpec.startsWith("public:")
          ? "anon"
          : "authenticated";
        const effectivePattern = rawSpec.startsWith("public:") ? rawSpec.slice("public:".length).trim() : pattern;
        const pred = compileRealtimeTopicPredicate(
          effectivePattern,
          role,
          `model ${model.modelName} @@meta("supacloud:realtimeChannel")`,
        );
        const suffix = channels.length > 1 ? `_${cIdx + 1}` : "";
        const selectName = `supacloud_rt_${tableSlug}${suffix}_${role}_select`.slice(0, 63);
        stmts.push(`DROP POLICY IF EXISTS ${quoteIdent(selectName)} ON "realtime"."messages";`);
        stmts.push(
          `CREATE POLICY ${quoteIdent(selectName)} ON "realtime"."messages" AS PERMISSIVE FOR SELECT TO ${quoteIdent(role)} USING (${pred});`,
        );
        specs.push({
          schema: "realtime",
          table: "messages",
          name: selectName,
          command: "select",
          role,
          permissive: true,
          usingExpr: pred,
        });

        if (!isReadOnly && role === "authenticated") {
          const insertName = `supacloud_rt_${tableSlug}${suffix}_${role}_insert`.slice(0, 63);
          stmts.push(`DROP POLICY IF EXISTS ${quoteIdent(insertName)} ON "realtime"."messages";`);
          stmts.push(
            `CREATE POLICY ${quoteIdent(insertName)} ON "realtime"."messages" AS PERMISSIVE FOR INSERT TO ${quoteIdent(role)} WITH CHECK (${pred});`,
          );
          specs.push({
            schema: "realtime",
            table: "messages",
            name: insertName,
            command: "insert",
            role,
            permissive: true,
            checkExpr: pred,
          });
        }
      }
      const roles = [...new Set(specs.map((s) => s.role))].sort();
      policyGroups.push({
        role: roles[0] ?? "authenticated",
        roles: roles.length > 0 ? roles : ["authenticated"],
        forceRls: false,
        customSqlTables: [],
        policies: specs,
        columnDenies: [],
        statements: stmts,
        sql: `${stmts.join("\n")}\n`,
      });
    }
  }

  const channelPolicies: EmittedPolicyRls = policyGroups.length > 0
    ? combinePolicyRls(policyGroups)
    : {
        role: "authenticated",
        roles: ["authenticated"],
        forceRls: false,
        customSqlTables: [],
        policies: [],
        columnDenies: [],
        statements: [],
        sql: "",
      };

  return {
    channelPolicies,
    ddlArtifacts,
    publicationTables,
  };
}

function buildAuditInfrastructureArtifact(): DataPlaneDdlArtifact {
  const statements = [
    [
      `CREATE TABLE IF NOT EXISTS "public"."supacloud_audit_logs" (`,
      `  "id" bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,`,
      `  "table_schema" text NOT NULL,`,
      `  "table_name" text NOT NULL,`,
      `  "operation" text NOT NULL CHECK ("operation" IN ('INSERT', 'UPDATE', 'DELETE')),`,
      `  "record_pk" text NOT NULL,`,
      `  "tenant_id" text,`,
      `  "actor_id" text,`,
      `  "old_row" jsonb,`,
      `  "new_row" jsonb,`,
      `  "occurred_at" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP`,
      `);`,
    ].join("\n"),
    `CREATE INDEX IF NOT EXISTS "idx_supacloud_audit_logs_table_pk" ON "public"."supacloud_audit_logs" ("table_schema", "table_name", "record_pk");`,
    `CREATE INDEX IF NOT EXISTS "idx_supacloud_audit_logs_tenant_id" ON "public"."supacloud_audit_logs" ("tenant_id");`,
    `ALTER TABLE "public"."supacloud_audit_logs" ENABLE ROW LEVEL SECURITY;`,
    `ALTER TABLE "public"."supacloud_audit_logs" FORCE ROW LEVEL SECURITY;`,
    [
      `DO $supacloud_audit_acl$`,
      `BEGIN`,
      `  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'anon') THEN`,
      `    REVOKE ALL ON TABLE "public"."supacloud_audit_logs" FROM "anon";`,
      `  END IF;`,
      `  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'authenticated') THEN`,
      `    REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON TABLE "public"."supacloud_audit_logs" FROM "authenticated";`,
      `  END IF;`,
      `END $supacloud_audit_acl$;`,
    ].join("\n"),
    [
      `CREATE OR REPLACE FUNCTION "public"."supacloud_guard_immutable_audit_logs"()`,
      `RETURNS trigger`,
      `LANGUAGE plpgsql`,
      `SET search_path = ''`,
      `AS $fn$`,
      `BEGIN`,
      `  RAISE EXCEPTION 'supacloud_audit_logs is append-only and immutable' USING ERRCODE = '42501';`,
      `END;`,
      `$fn$;`,
    ].join("\n"),
    `DROP TRIGGER IF EXISTS "trg_supacloud_audit_logs_immutable" ON "public"."supacloud_audit_logs";`,
    `CREATE TRIGGER "trg_supacloud_audit_logs_immutable" BEFORE UPDATE OR DELETE ON "public"."supacloud_audit_logs" FOR EACH ROW EXECUTE FUNCTION "public"."supacloud_guard_immutable_audit_logs"();`,
  ];
  return {
    id: "audit_table:public.supacloud_audit_logs",
    kind: "audit_table",
    targetTable: "public.supacloud_audit_logs",
    signature: "audit_table:v1:public.supacloud_audit_logs",
    statements,
    sql: `${statements.join("\n")}\n`,
  };
}

/**
 * Emits deterministic PostgreSQL trigger DDL from ZModel:
 * - `@updatedAt` timestamp auto-refresh triggers (`BEFORE UPDATE`)
 * - `@@meta("supacloud:optimisticLock", "true" | "strict" | "<col>")` monotonic version guards (`BEFORE UPDATE`)
 * - `@@meta("supacloud:audit", "true")` append-only audit trail triggers (`AFTER INSERT OR UPDATE OR DELETE`)
 */
export function emitModelTriggers(
  zmodelSource: string,
  options: EmitModelTriggersOptions = {},
): EmittedModelTriggers {
  const models = parseZModelModelsForDataPlane(zmodelSource);
  const ddlArtifacts: DataPlaneDdlArtifact[] = [];
  const updatedAtTables: string[] = [];
  const optimisticLockTables: string[] = [];
  const auditedTables: string[] = [];

  const anyAudited = models.some(
    (m) => !m.ignored && (m.metas.get("supacloud:audit") ?? []).some((v) => v.trim().toLowerCase() === "true"),
  );
  if (anyAudited) {
    ddlArtifacts.push(buildAuditInfrastructureArtifact());
  }

  for (const model of models) {
    if (model.ignored) continue;
    const qualified = `${model.schema}.${model.table}`;
    const quotedTable = `${quoteIdent(model.schema)}.${quoteIdent(model.table)}`;
    const slug = `${sanitizeSlug(model.schema)}_${sanitizeSlug(model.table)}`;

    // 1. @updatedAt trigger
    if (model.updatedAtColumns.length > 0) {
      updatedAtTables.push(qualified);
      const fnName = `supacloud_touch_${slug}_updated_at`.slice(0, 63);
      const trgName = `trg_supacloud_${slug}_updated_at`.slice(0, 63);
      const assignments = model.updatedAtColumns
        .map((col) => `  NEW.${quoteIdent(col)} := pg_catalog.clock_timestamp();`)
        .join("\n");
      const statements = [
        [
          `CREATE OR REPLACE FUNCTION ${quoteIdent(model.schema)}.${quoteIdent(fnName)}()`,
          `RETURNS trigger`,
          `LANGUAGE plpgsql`,
          `SET search_path = ''`,
          `AS $fn$`,
          `BEGIN`,
          assignments,
          `  RETURN NEW;`,
          `END;`,
          `$fn$;`,
        ].join("\n"),
        `DROP TRIGGER IF EXISTS ${quoteIdent(trgName)} ON ${quotedTable};`,
        `CREATE TRIGGER ${quoteIdent(trgName)} BEFORE UPDATE ON ${quotedTable} FOR EACH ROW EXECUTE FUNCTION ${quoteIdent(model.schema)}.${quoteIdent(fnName)}();`,
      ];
      ddlArtifacts.push({
        id: `trigger:${qualified}:${trgName}`,
        kind: "trigger",
        targetTable: qualified,
        signature: `updated_at:${qualified}:${model.updatedAtColumns.join(",")}`,
        statements,
        sql: `${statements.join("\n")}\n`,
      });
    }

    // 2. Optimistic lock trigger on version column
    const lockMeta = model.metas.get("supacloud:optimisticLock")?.[0]?.trim();
    const shouldLock = (lockMeta !== undefined && lockMeta !== "false")
      || (options.autoOptimisticLock === true && model.versionColumns.length > 0);
    if (shouldLock) {
      const strictMode = lockMeta === "strict";
      const versionCol = lockMeta && lockMeta !== "true" && lockMeta !== "strict"
        ? lockMeta
        : (model.versionColumns[0] ?? "version");
      optimisticLockTables.push(qualified);
      const fnName = `supacloud_lock_${slug}_${sanitizeSlug(versionCol)}`.slice(0, 63);
      const trgName = `trg_supacloud_${slug}_optimistic_lock`.slice(0, 63);
      const bodyLines = strictMode
        ? [
            `  IF NEW.${quoteIdent(versionCol)} IS DISTINCT FROM (OLD.${quoteIdent(versionCol)} + 1) THEN`,
            `    RAISE EXCEPTION 'Optimistic concurrency conflict on ${escapeSqlLiteral(qualified)}.${escapeSqlLiteral(versionCol)} (expected %, got %)', OLD.${quoteIdent(versionCol)} + 1, NEW.${quoteIdent(versionCol)} USING ERRCODE = '40001';`,
            `  END IF;`,
          ]
        : [
            `  IF NEW.${quoteIdent(versionCol)} IS NULL OR NEW.${quoteIdent(versionCol)} < OLD.${quoteIdent(versionCol)} OR NEW.${quoteIdent(versionCol)} > (OLD.${quoteIdent(versionCol)} + 1) THEN`,
            `    RAISE EXCEPTION 'Optimistic concurrency conflict on ${escapeSqlLiteral(qualified)}.${escapeSqlLiteral(versionCol)} (current %, got %)', OLD.${quoteIdent(versionCol)}, NEW.${quoteIdent(versionCol)} USING ERRCODE = '40001';`,
            `  ELSIF NEW.${quoteIdent(versionCol)} = OLD.${quoteIdent(versionCol)} THEN`,
            `    NEW.${quoteIdent(versionCol)} := OLD.${quoteIdent(versionCol)} + 1;`,
            `  END IF;`,
          ];
      const statements = [
        [
          `CREATE OR REPLACE FUNCTION ${quoteIdent(model.schema)}.${quoteIdent(fnName)}()`,
          `RETURNS trigger`,
          `LANGUAGE plpgsql`,
          `SET search_path = ''`,
          `AS $fn$`,
          `BEGIN`,
          ...bodyLines,
          `  RETURN NEW;`,
          `END;`,
          `$fn$;`,
        ].join("\n"),
        `DROP TRIGGER IF EXISTS ${quoteIdent(trgName)} ON ${quotedTable};`,
        `CREATE TRIGGER ${quoteIdent(trgName)} BEFORE UPDATE ON ${quotedTable} FOR EACH ROW EXECUTE FUNCTION ${quoteIdent(model.schema)}.${quoteIdent(fnName)}();`,
      ];
      ddlArtifacts.push({
        id: `trigger:${qualified}:${trgName}`,
        kind: "trigger",
        targetTable: qualified,
        signature: `optimistic_lock:${strictMode ? "strict" : "auto"}:${qualified}:${versionCol}`,
        statements,
        sql: `${statements.join("\n")}\n`,
      });
    }

    // 3. Immutable audit trail trigger
    const auditEnabled = (model.metas.get("supacloud:audit") ?? []).some((v) => v.trim().toLowerCase() === "true");
    if (auditEnabled) {
      auditedTables.push(qualified);
      const fnName = `supacloud_audit_${slug}`.slice(0, 63);
      const trgName = `trg_supacloud_${slug}_audit`.slice(0, 63);
      const pkNewExpr = model.pkColumns.length > 0
        ? model.pkColumns.map((c) => `COALESCE(NEW.${quoteIdent(c)}::text, '')`).join(` || ':' || `)
        : `''`;
      const pkOldExpr = model.pkColumns.length > 0
        ? model.pkColumns.map((c) => `COALESCE(OLD.${quoteIdent(c)}::text, '')`).join(` || ':' || `)
        : `''`;
      const tenantNewExpr = model.tenantColumn ? `NEW.${quoteIdent(model.tenantColumn)}::text` : `NULL`;
      const tenantOldExpr = model.tenantColumn ? `OLD.${quoteIdent(model.tenantColumn)}::text` : `NULL`;
      const buildJsonExpr = (rowVar: "OLD" | "NEW"): string => {
        if (model.piiColumns.length === 0) return `pg_catalog.to_jsonb(${rowVar})`;
        const maskPairs = model.piiColumns
          .map(
            (col) =>
              `'${escapeSqlLiteral(col)}', CASE WHEN ${rowVar}.${quoteIdent(col)} IS NULL THEN NULL ELSE '[REDACTED]' END`,
          )
          .join(", ");
        return `(pg_catalog.to_jsonb(${rowVar}) || pg_catalog.jsonb_build_object(${maskPairs}))`;
      };
      const oldJsonExpr = buildJsonExpr("OLD");
      const newJsonExpr = buildJsonExpr("NEW");

      const statements = [
        [
          `CREATE OR REPLACE FUNCTION ${quoteIdent(model.schema)}.${quoteIdent(fnName)}()`,
          `RETURNS trigger`,
          `LANGUAGE plpgsql`,
          `SECURITY DEFINER`,
          `SET search_path = ''`,
          `AS $fn$`,
          `DECLARE`,
          `  v_claims jsonb;`,
          `  v_actor text;`,
          `  v_pk text;`,
          `  v_tenant text;`,
          `BEGIN`,
          `  v_claims := COALESCE(NULLIF(pg_catalog.current_setting('request.jwt.claims', true), ''), '{}')::jsonb;`,
          `  v_actor := COALESCE(v_claims ->> 'sub', v_claims ->> 'id', NULLIF(pg_catalog.current_setting('request.jwt.claim.sub', true), ''));`,
          `  IF TG_OP = 'DELETE' THEN`,
          `    v_pk := ${pkOldExpr};`,
          `    v_tenant := COALESCE(${tenantOldExpr}, v_claims ->> 'tenantId', v_claims ->> 'tenant_id');`,
          `    INSERT INTO "public"."supacloud_audit_logs" ("table_schema", "table_name", "operation", "record_pk", "tenant_id", "actor_id", "old_row", "new_row")`,
          `    VALUES ('${escapeSqlLiteral(model.schema)}', '${escapeSqlLiteral(model.table)}', TG_OP, v_pk, v_tenant, v_actor, ${oldJsonExpr}, NULL);`,
          `    RETURN OLD;`,
          `  ELSE`,
          `    v_pk := ${pkNewExpr};`,
          `    v_tenant := COALESCE(${tenantNewExpr}, v_claims ->> 'tenantId', v_claims ->> 'tenant_id');`,
          `    INSERT INTO "public"."supacloud_audit_logs" ("table_schema", "table_name", "operation", "record_pk", "tenant_id", "actor_id", "old_row", "new_row")`,
          `    VALUES ('${escapeSqlLiteral(model.schema)}', '${escapeSqlLiteral(model.table)}', TG_OP, v_pk, v_tenant, v_actor, CASE WHEN TG_OP = 'UPDATE' THEN ${oldJsonExpr} ELSE NULL END, ${newJsonExpr});`,
          `    RETURN NEW;`,
          `  END IF;`,
          `END;`,
          `$fn$;`,
        ].join("\n"),
        `DROP TRIGGER IF EXISTS ${quoteIdent(trgName)} ON ${quotedTable};`,
        `CREATE TRIGGER ${quoteIdent(trgName)} AFTER INSERT OR UPDATE OR DELETE ON ${quotedTable} FOR EACH ROW EXECUTE FUNCTION ${quoteIdent(model.schema)}.${quoteIdent(fnName)}();`,
      ];
      ddlArtifacts.push({
        id: `trigger:${qualified}:${trgName}`,
        kind: "trigger",
        targetTable: qualified,
        signature: `audit:v1:${qualified}:${model.pkColumns.join(",")}:${model.tenantColumn ?? ""}:${model.piiColumns.join(",")}`,
        statements,
        sql: `${statements.join("\n")}\n`,
      });
    }

    // 4. Finite State Machine (FSM) transition guard trigger
    const fsmSpecs = model.metas.get("supacloud:transitions") ?? [];
    for (const rawSpec of fsmSpecs) {
      const parsed = parseSingleTransitionSpec(model, rawSpec);
      if (!parsed) continue;
      const colSlug = sanitizeSlug(parsed.columnName);
      const fnName = `supacloud_fsm_${slug}_${colSlug}`.slice(0, 63);
      const trgName = `trg_supacloud_${slug}_fsm_${colSlug}`.slice(0, 63);
      const branches = Object.entries(parsed.transitions)
        .map(([fromState, targets]) => {
          const inList = targets.map((t) => `'${escapeSqlLiteral(t)}'`).join(", ");
          return `(OLD.${quoteIdent(parsed.columnName)}::text = '${escapeSqlLiteral(fromState)}' AND NEW.${quoteIdent(parsed.columnName)}::text IN (${inList}))`;
        })
        .join(" OR ");
      const statements = [
        [
          `CREATE OR REPLACE FUNCTION ${quoteIdent(model.schema)}.${quoteIdent(fnName)}()`,
          `RETURNS trigger`,
          `LANGUAGE plpgsql`,
          `SET search_path = ''`,
          `AS $fn$`,
          `BEGIN`,
          `  IF NEW.${quoteIdent(parsed.columnName)} IS DISTINCT FROM OLD.${quoteIdent(parsed.columnName)} THEN`,
          `    IF NOT (${branches}) THEN`,
          `      RAISE EXCEPTION 'Invalid state transition on ${escapeSqlLiteral(qualified)}.${escapeSqlLiteral(parsed.columnName)}: % -> %', OLD.${quoteIdent(parsed.columnName)}, NEW.${quoteIdent(parsed.columnName)} USING ERRCODE = '23514';`,
          `    END IF;`,
          `  END IF;`,
          `  RETURN NEW;`,
          `END;`,
          `$fn$;`,
        ].join("\n"),
        `DROP TRIGGER IF EXISTS ${quoteIdent(trgName)} ON ${quotedTable};`,
        `CREATE TRIGGER ${quoteIdent(trgName)} BEFORE UPDATE ON ${quotedTable} FOR EACH ROW EXECUTE FUNCTION ${quoteIdent(model.schema)}.${quoteIdent(fnName)}();`,
      ];
      ddlArtifacts.push({
        id: `trigger:${qualified}:${trgName}`,
        kind: "trigger",
        targetTable: qualified,
        signature: `fsm:${qualified}:${parsed.columnName}:${JSON.stringify(parsed.transitions)}`,
        statements,
        sql: `${statements.join("\n")}\n`,
      });
    }
  }

  const fsmTables = [...new Set(
    ddlArtifacts
      .filter((a) => a.kind === "trigger" && a.signature.startsWith("fsm:"))
      .map((a) => a.targetTable),
  )];

  return {
    ddlArtifacts,
    updatedAtTables,
    optimisticLockTables,
    auditedTables,
    fsmTables,
  };
}

/**
 * Projects `@@meta("supacloud:hybridSearch", "fields=title,content;dim=1536")`
 * into `pgvector` + `pg_trgm` extensions, stored `tsvector` column, HNSW/GIN indexes,
 * and a `SECURITY INVOKER` (caller-RLS-enforced) Reciprocal Rank Fusion (`RRF`) match RPC.
 */
export function emitHybridSearchProjection(zmodelSource: string): EmittedHybridSearchProjection {
  const models = parseZModelModelsForDataPlane(zmodelSource);
  const ddlArtifacts: DataPlaneDdlArtifact[] = [];
  const specs: HybridSearchModelSpec[] = [];

  for (const model of models) {
    if (model.ignored) continue;
    const rawConfigs = model.metas.get("supacloud:hybridSearch") ?? [];
    const raw = rawConfigs[0]?.trim();
    if (!raw) continue;

    const kv = new Map<string, string>();
    for (const pair of raw.split(";")) {
      const eq = pair.indexOf("=");
      if (eq > 0) {
        kv.set(pair.slice(0, eq).trim().toLowerCase(), pair.slice(eq + 1).trim());
      }
    }
    const fieldsRaw = kv.get("fields") ?? "";
    const fieldNames = fieldsRaw.split(",").map((s) => s.trim()).filter(Boolean);
    if (fieldNames.length === 0) {
      throw new PolicyRlsError(
        `@@meta("supacloud:hybridSearch") on ${model.modelName} requires "fields=col1,col2"`,
      );
    }
    const textColumns = fieldNames.map((f) => {
      const col = model.fieldToColumn.get(f);
      if (!col) {
        throw new PolicyRlsError(
          `Unknown field "${f}" in @@meta("supacloud:hybridSearch") on model ${model.modelName}`,
        );
      }
      return col;
    });
    const dimensions = Number.parseInt(kv.get("dim") ?? "1536", 10);
    if (!Number.isInteger(dimensions) || dimensions < 1 || dimensions > 16_000) {
      throw new PolicyRlsError(`Invalid vector dimension in @@meta("supacloud:hybridSearch") on ${model.modelName}`);
    }
    const embeddingColumn = kv.get("embedding") ?? "embedding";
    const searchTextColumn = kv.get("searchtext") ?? "search_text";
    const ftsConfig = kv.get("ftsconfig") ?? "simple";
    if (!IDENT_SAFE_RE.test(ftsConfig)) {
      throw new PolicyRlsError(`Invalid ftsConfig "${ftsConfig}" on ${model.modelName}`);
    }
    const pkColumn = model.pkColumns[0] ?? "id";
    const rpcName = kv.get("rpc") ?? `match_${sanitizeSlug(model.table)}_hybrid`;
    if (!IDENT_SAFE_RE.test(rpcName)) {
      throw new PolicyRlsError(`Invalid hybrid search rpc name "${rpcName}" on ${model.modelName}`);
    }

    const qualified = `${model.schema}.${model.table}`;
    const quotedTable = `${quoteIdent(model.schema)}.${quoteIdent(model.table)}`;
    const tableSlug = sanitizeSlug(model.table);
    const concatExpr = textColumns
      .map((col) => `COALESCE(${quoteIdent(col)}::text, '')`)
      .join(` || ' ' || `);

    const statements: string[] = [
      `CREATE EXTENSION IF NOT EXISTS "vector";`,
      `CREATE EXTENSION IF NOT EXISTS "pg_trgm";`,
      `ALTER TABLE ${quotedTable} ADD COLUMN IF NOT EXISTS ${quoteIdent(embeddingColumn)} vector(${dimensions});`,
      `ALTER TABLE ${quotedTable} ADD COLUMN IF NOT EXISTS ${quoteIdent(searchTextColumn)} tsvector GENERATED ALWAYS AS (to_tsvector('${escapeSqlLiteral(ftsConfig)}', ${concatExpr})) STORED;`,
      // pgvector rejects an HNSW index above 2000 dimensions; keep the exact-match scan and say so instead of failing the migration.
      dimensions <= HNSW_MAX_DIMENSIONS
        ? `CREATE INDEX IF NOT EXISTS ${quoteIdent(`idx_${tableSlug}_${sanitizeSlug(embeddingColumn)}_hnsw`)} ON ${quotedTable} USING hnsw (${quoteIdent(embeddingColumn)} vector_cosine_ops) WHERE ${quoteIdent(embeddingColumn)} IS NOT NULL;`
        : `-- REVIEW REQUIRED: pgvector hnsw supports at most ${HNSW_MAX_DIMENSIONS} dimensions, ${qualified}.${embeddingColumn} is vector(${dimensions}); no ANN index was emitted. Reduce "dim" or add a halfvec/ivfflat index deliberately.`,
      `CREATE INDEX IF NOT EXISTS ${quoteIdent(`idx_${tableSlug}_${sanitizeSlug(searchTextColumn)}_gin`)} ON ${quotedTable} USING gin (${quoteIdent(searchTextColumn)});`,
      [
        `CREATE OR REPLACE FUNCTION ${quoteIdent(model.schema)}.${quoteIdent(rpcName)}(`,
        `  query_text text,`,
        `  query_embedding vector(${dimensions}) DEFAULT NULL,`,
        `  match_count integer DEFAULT 10,`,
        `  rrf_k integer DEFAULT 60`,
        `)`,
        `RETURNS TABLE ("id" text, "rrf_score" double precision, "fts_rank" integer, "vec_rank" integer)`,
        `LANGUAGE sql`,
        `STABLE`,
        `SECURITY INVOKER`,
        // Unquoted list: a single-quoted value is stored as one schema name containing a comma,
        // which makes the SQL body fail validation with `operator does not exist: vector <=>`.
        `SET search_path = public, extensions`,
        `AS $fn$`,
        `  WITH fts AS (`,
        `    SELECT t.${quoteIdent(pkColumn)}::text AS "id",`,
        `           pg_catalog.row_number() OVER (`,
        `             ORDER BY ts_rank_cd(t.${quoteIdent(searchTextColumn)}, websearch_to_tsquery('${escapeSqlLiteral(ftsConfig)}', COALESCE(query_text, ''))) DESC`,
        `           )::integer AS rnk`,
        `    FROM ${quotedTable} t`,
        `    WHERE COALESCE(pg_catalog.btrim(query_text), '') <> ''`,
        `      AND t.${quoteIdent(searchTextColumn)} @@ websearch_to_tsquery('${escapeSqlLiteral(ftsConfig)}', query_text)`,
        `    LIMIT GREATEST(match_count * 3, 20)`,
        `  ),`,
        `  vec AS (`,
        `    SELECT t.${quoteIdent(pkColumn)}::text AS "id",`,
        `           pg_catalog.row_number() OVER (`,
        `             ORDER BY (t.${quoteIdent(embeddingColumn)} <=> query_embedding) ASC`,
        `           )::integer AS rnk`,
        `    FROM ${quotedTable} t`,
        `    WHERE query_embedding IS NOT NULL`,
        `      AND t.${quoteIdent(embeddingColumn)} IS NOT NULL`,
        `    ORDER BY (t.${quoteIdent(embeddingColumn)} <=> query_embedding) ASC`,
        `    LIMIT GREATEST(match_count * 3, 20)`,
        `  )`,
        `  SELECT COALESCE(fts."id", vec."id") AS "id",`,
        `         (COALESCE(1.0 / (GREATEST(rrf_k, 1) + fts.rnk), 0.0) + COALESCE(1.0 / (GREATEST(rrf_k, 1) + vec.rnk), 0.0))::double precision AS "rrf_score",`,
        `         fts.rnk AS "fts_rank",`,
        `         vec.rnk AS "vec_rank"`,
        `  FROM fts`,
        `  FULL OUTER JOIN vec ON fts."id" = vec."id"`,
        `  ORDER BY "rrf_score" DESC`,
        `  LIMIT GREATEST(match_count, 1);`,
        `$fn$;`,
      ].join("\n"),
    ];

    ddlArtifacts.push({
      id: `hybrid_search:${qualified}:${rpcName}`,
      kind: "hybrid_search",
      targetTable: qualified,
      signature: `hybrid_search:${qualified}:${textColumns.join(",")}:${dimensions}:${embeddingColumn}:${ftsConfig}`,
      statements,
      sql: `${statements.join("\n")}\n`,
    });
    specs.push({
      modelName: model.modelName,
      schema: model.schema,
      table: model.table,
      pkColumn,
      textColumns,
      embeddingColumn,
      searchTextColumn,
      dimensions,
      ftsConfig,
      rpcName,
    });
  }

  return {
    ddlArtifacts,
    models: specs,
  };
}

function normalizeSqlForDiff(sql: string): string {
  return sql
    .replace(/--[^\n]*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractLatestFunctionBodies(migrations: readonly string[]): Map<string, string> {
  const map = new Map<string, string>();
  const fnRe = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+("[^"]+"\."[^"]+"|"[^"]+"\.[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_.]*)\s*\([^)]*\)[\s\S]*?(\$[A-Za-z0-9_]*\$)[\s\S]*?\2\s*;/gi;
  for (const sql of migrations) {
    for (const match of sql.matchAll(fnRe)) {
      const fnName = match[1]!.replaceAll('"', "").toLowerCase();
      map.set(fnName, normalizeSqlForDiff(match[0]!));
    }
  }
  return map;
}

function extractLatestViewBodies(migrations: readonly string[]): Map<string, string> {
  const map = new Map<string, string>();
  const viewRe = /CREATE\s+(?:OR\s+REPLACE\s+)?VIEW\s+("[^"]+"\."[^"]+"|[A-Za-z_][A-Za-z0-9_.]*)\s+AS\b[\s\S]*?;/gi;
  for (const sql of migrations) {
    for (const match of sql.matchAll(viewRe)) {
      const viewName = match[1]!.replaceAll('"', "").toLowerCase();
      map.set(viewName, normalizeSqlForDiff(match[0]!));
    }
  }
  return map;
}

/**
 * Incrementally diffs desired `DataPlaneDdlArtifact` items (triggers, audit tables,
 * Realtime publications, bucket seeds) against chronological migration files.
 */
/**
 * Projects `@@meta("supacloud:outbox", "queue=<queue>;events=insert,update,delete")`
 * into a transactional `public.supacloud_outbox_events` ledger, optional `pgmq` queue delivery,
 * and PII-masked CloudEvents 1.0 `AFTER INSERT OR UPDATE OR DELETE` PL/pgSQL triggers.
 */
export function emitOutboxProjection(zmodelSource: string): EmittedOutboxProjection {
  const parsedModels = parseZModelModelsForDataPlane(zmodelSource);
  const ddlArtifacts: DataPlaneDdlArtifact[] = [];
  const outboxModels: OutboxModelSpec[] = [];
  let emittedOutboxTable = false;

  for (const model of parsedModels) {
    if (model.ignored) continue;
    const rawSpecs = model.metas.get("supacloud:outbox") ?? [];
    if (rawSpecs.length === 0) continue;

    if (!emittedOutboxTable) {
      emittedOutboxTable = true;
      const tableStmts = [
        `CREATE TABLE IF NOT EXISTS "public"."supacloud_outbox_events" ("id" bigserial PRIMARY KEY, "queue_name" text NOT NULL, "event_type" text NOT NULL, "source_table" text NOT NULL, "record_pk" text NOT NULL, "tenant_id" text, "actor_id" text, "payload" jsonb NOT NULL, "created_at" timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP);`,
        `ALTER TABLE "public"."supacloud_outbox_events" ENABLE ROW LEVEL SECURITY;`,
        `CREATE INDEX IF NOT EXISTS "idx_supacloud_outbox_events_queue" ON "public"."supacloud_outbox_events" ("queue_name", "id");`,
      ];
      ddlArtifacts.push({
        id: "outbox_table:public.supacloud_outbox_events",
        kind: "outbox",
        targetTable: "public.supacloud_outbox_events",
        signature: "outbox_table:v1",
        statements: tableStmts,
        sql: `${tableStmts.join("\n")}\n`,
      });
    }

    for (const rawSpec of rawSpecs) {
      const kv = new Map<string, string>();
      for (const part of rawSpec.split(";")) {
        const eq = part.indexOf("=");
        if (eq > 0) {
          kv.set(part.slice(0, eq).trim().toLowerCase(), part.slice(eq + 1).trim());
        } else if (part.trim() && part.trim().toLowerCase() !== "true") {
          kv.set("queue", part.trim());
        }
      }
      const rawQueue = kv.get("queue") ?? `${model.table}_events`;
      const queueName = rawQueue.replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").toLowerCase().slice(0, 47) || `${sanitizeSlug(model.table)}_events`;
      const rawEvents = (kv.get("events") ?? "insert,update,delete")
        .split(",")
        .map((s) => s.trim().toLowerCase())
        .filter((s): s is OutboxEventKind => s === "insert" || s === "update" || s === "delete");
      const events: readonly OutboxEventKind[] = rawEvents.length > 0 ? [...new Set(rawEvents)] : ["insert", "update", "delete"];

      const qualified = `${model.schema}.${model.table}`;
      const quotedTable = `${quoteIdent(model.schema)}.${quoteIdent(model.table)}`;
      const slug = sanitizeSlug(`${model.schema}_${model.table}_${queueName}`);
      const fnName = `supacloud_outbox_${slug}`.slice(0, 63);
      const trgName = `trg_supacloud_${slug}_outbox`.slice(0, 63);

      const pkNewExpr = model.pkColumns.length > 0
        ? model.pkColumns.map((c) => `COALESCE(NEW.${quoteIdent(c)}::text, '')`).join(` || ':' || `)
        : `''`;
      const pkOldExpr = model.pkColumns.length > 0
        ? model.pkColumns.map((c) => `COALESCE(OLD.${quoteIdent(c)}::text, '')`).join(` || ':' || `)
        : `''`;
      const tenantNewExpr = model.tenantColumn ? `NEW.${quoteIdent(model.tenantColumn)}::text` : `NULL`;
      const tenantOldExpr = model.tenantColumn ? `OLD.${quoteIdent(model.tenantColumn)}::text` : `NULL`;

      const buildMaskedJson = (rowVar: "OLD" | "NEW"): string => {
        if (model.piiColumns.length === 0) return `pg_catalog.to_jsonb(${rowVar})`;
        const pairs = model.piiColumns
          .map((col) => `'${escapeSqlLiteral(col)}', CASE WHEN ${rowVar}.${quoteIdent(col)} IS NULL THEN NULL ELSE '[REDACTED]' END`)
          .join(", ");
        return `(pg_catalog.to_jsonb(${rowVar}) || pg_catalog.jsonb_build_object(${pairs}))`;
      };

      const eventSqlClause = events.map((e) => e.toUpperCase()).join(" OR ");
      const fnStmt = [
        `CREATE OR REPLACE FUNCTION ${quoteIdent(model.schema)}.${quoteIdent(fnName)}()`,
        `RETURNS trigger`,
        `LANGUAGE plpgsql`,
        `SECURITY DEFINER`,
        `SET search_path = ''`,
        `AS $fn$`,
        `DECLARE`,
        `  v_jwt jsonb;`,
        `  v_actor text;`,
        `  v_tenant text;`,
        `  v_pk text;`,
        `  v_data jsonb;`,
        `  v_event_type text;`,
        `  v_envelope jsonb;`,
        `BEGIN`,
        `  BEGIN`,
        `    v_jwt := NULLIF(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb;`,
        `  EXCEPTION WHEN OTHERS THEN`,
        `    v_jwt := NULL;`,
        `  END;`,
        `  v_actor := COALESCE(v_jwt ->> 'sub', v_jwt ->> 'id', NULLIF(pg_catalog.current_setting('request.jwt.claim.sub', true), ''));`,
        `  IF TG_OP = 'DELETE' THEN`,
        `    v_tenant := COALESCE(${tenantOldExpr}, v_jwt ->> 'tenantId');`,
        `    v_pk := ${pkOldExpr};`,
        `    v_data := ${buildMaskedJson("OLD")};`,
        `  ELSE`,
        `    v_tenant := COALESCE(${tenantNewExpr}, v_jwt ->> 'tenantId');`,
        `    v_pk := ${pkNewExpr};`,
        `    v_data := ${buildMaskedJson("NEW")};`,
        `  END IF;`,
        `  v_event_type := '${escapeSqlLiteral(model.table)}.' || pg_catalog.lower(TG_OP);`,
        `  v_envelope := pg_catalog.jsonb_build_object('specversion', '1.0', 'type', v_event_type, 'source', '${escapeSqlLiteral(qualified)}', 'subject', v_pk, 'tenant_id', v_tenant, 'actor_id', v_actor, 'time', CURRENT_TIMESTAMP, 'data', v_data);`,
        `  INSERT INTO "public"."supacloud_outbox_events" ("queue_name", "event_type", "source_table", "record_pk", "tenant_id", "actor_id", "payload") VALUES ('${escapeSqlLiteral(queueName)}', v_event_type, '${escapeSqlLiteral(qualified)}', v_pk, v_tenant, v_actor, v_envelope);`,
        `  IF EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'pgmq') THEN`,
        `    EXECUTE 'SELECT pgmq.send($1, $2)' USING '${escapeSqlLiteral(queueName)}', v_envelope;`,
        `  END IF;`,
        `  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;`,
        `  RETURN NEW;`,
        `END;`,
        `$fn$;`,
      ].join("\n");

      const pgmqInitStmt = [
        `DO $supacloud_pgmq$ BEGIN`,
        `  IF EXISTS (SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'pgmq') THEN`,
        `    IF NOT EXISTS (SELECT 1 FROM pgmq.list_queues() WHERE queue_name = '${escapeSqlLiteral(queueName)}') THEN`,
        `      PERFORM pgmq.create('${escapeSqlLiteral(queueName)}');`,
        `    END IF;`,
        `  END IF;`,
        `END $supacloud_pgmq$;`,
      ].join(" ");

      const statements = [
        pgmqInitStmt,
        fnStmt,
        `DROP TRIGGER IF EXISTS ${quoteIdent(trgName)} ON ${quotedTable};`,
        `CREATE TRIGGER ${quoteIdent(trgName)} AFTER ${eventSqlClause} ON ${quotedTable} FOR EACH ROW EXECUTE FUNCTION ${quoteIdent(model.schema)}.${quoteIdent(fnName)}();`,
      ];
      ddlArtifacts.push({
        id: `outbox:${qualified}:${queueName}`,
        kind: "outbox",
        targetTable: qualified,
        signature: `outbox:v2:${qualified}:${queueName}:${events.join(",")}:pii=${model.piiColumns.join(",")}`,
        statements,
        sql: `${statements.join("\n")}\n`,
      });
      outboxModels.push({
        modelName: model.modelName,
        schema: model.schema,
        table: model.table,
        queueName,
        events,
        piiColumns: [...model.piiColumns],
      });
    }
  }

  return {
    ddlArtifacts,
    models: outboxModels,
  };
}

/**
 * Projects `@@meta("supacloud:softDelete", "<fieldName>")` into partial active-row
 * B-tree indexes and `SECURITY INVOKER` `soft_delete_<table>` / `restore_<table>` RPCs.
 */
export function emitSoftDeleteProjection(zmodelSource: string): EmittedSoftDeleteProjection {
  const parsedModels = parseZModelModelsForDataPlane(zmodelSource);
  const ddlArtifacts: DataPlaneDdlArtifact[] = [];
  const specs: SoftDeleteModelSpec[] = [];

  for (const model of parsedModels) {
    if (model.ignored) continue;
    const rawValues = model.metas.get("supacloud:softDelete") ?? [];
    if (rawValues.length === 0) continue;
    const rawVal = rawValues[0]!.trim();
    const fieldName = !rawVal || rawVal === "true" ? "deletedAt" : rawVal;
    const columnName = model.fieldToColumn.get(fieldName);
    if (!columnName) {
      throw new PolicyRlsError(`${model.modelName} @@meta("supacloud:softDelete", "${rawVal}") references unknown field "${fieldName}"`);
    }
    const pkColumn = model.pkColumns[0] ?? "id";
    const qualified = `${model.schema}.${model.table}`;
    const quotedTable = `${quoteIdent(model.schema)}.${quoteIdent(model.table)}`;
    const softDeleteRpc = `soft_delete_${sanitizeSlug(model.table)}`.slice(0, 63);
    const restoreRpc = `restore_${sanitizeSlug(model.table)}`.slice(0, 63);
    const idxName = `idx_${sanitizeSlug(model.table)}_active_${sanitizeSlug(columnName)}`.slice(0, 63);

    const idxStmt = `CREATE INDEX IF NOT EXISTS ${quoteIdent(idxName)} ON ${quotedTable} (${quoteIdent(pkColumn)}) WHERE (${quoteIdent(columnName)} IS NULL);`;
    const softDeleteFnStmt = [
      `CREATE OR REPLACE FUNCTION ${quoteIdent(model.schema)}.${quoteIdent(softDeleteRpc)}(p_id text)`,
      `RETURNS integer`,
      `LANGUAGE plpgsql`,
      `SECURITY INVOKER`,
      `SET search_path = ''`,
      `AS $fn$`,
      `DECLARE`,
      `  v_count integer;`,
      `BEGIN`,
      `  PERFORM pg_catalog.set_config('supacloud.include_deleted', 'on', true);`,
      `  UPDATE ${quotedTable} SET ${quoteIdent(columnName)} = CURRENT_TIMESTAMP WHERE ${quoteIdent(pkColumn)}::text = p_id AND ${quoteIdent(columnName)} IS NULL;`,
      `  GET DIAGNOSTICS v_count = ROW_COUNT;`,
      `  PERFORM pg_catalog.set_config('supacloud.include_deleted', 'off', true);`,
      `  RETURN v_count;`,
      `END;`,
      `$fn$;`,
    ].join("\n");

    const restoreFnStmt = [
      `CREATE OR REPLACE FUNCTION ${quoteIdent(model.schema)}.${quoteIdent(restoreRpc)}(p_id text)`,
      `RETURNS integer`,
      `LANGUAGE plpgsql`,
      `SECURITY INVOKER`,
      `SET search_path = ''`,
      `AS $fn$`,
      `DECLARE`,
      `  v_count integer;`,
      `BEGIN`,
      `  PERFORM pg_catalog.set_config('supacloud.include_deleted', 'on', true);`,
      `  UPDATE ${quotedTable} SET ${quoteIdent(columnName)} = NULL WHERE ${quoteIdent(pkColumn)}::text = p_id AND ${quoteIdent(columnName)} IS NOT NULL;`,
      `  GET DIAGNOSTICS v_count = ROW_COUNT;`,
      `  PERFORM pg_catalog.set_config('supacloud.include_deleted', 'off', true);`,
      `  RETURN v_count;`,
      `END;`,
      `$fn$;`,
    ].join("\n");

    const statements = [idxStmt, softDeleteFnStmt, restoreFnStmt];
    ddlArtifacts.push({
      id: `soft_delete:${qualified}:${columnName}`,
      kind: "soft_delete",
      targetTable: qualified,
      signature: `soft_delete:${qualified}:${columnName}:${pkColumn}`,
      statements,
      sql: `${statements.join("\n")}\n`,
    });
    specs.push({
      modelName: model.modelName,
      schema: model.schema,
      table: model.table,
      fieldName,
      columnName,
      pkColumn,
      softDeleteRpc,
      restoreRpc,
    });
  }

  return {
    ddlArtifacts,
    models: specs,
  };
}

export function diffDataPlaneDdlArtifacts(
  desired: readonly DataPlaneDdlArtifact[],
  migrations: readonly string[],
): DataPlaneDdlDiffResult {
  const normalizedCombined = normalizeSqlForDiff(migrations.join("\n"));
  const latestFns = extractLatestFunctionBodies(migrations);
  const latestViews = extractLatestViewBodies(migrations);

  const extractFnEntries = (
    artifact: DataPlaneDdlArtifact,
  ): Array<{ readonly fnKey: string; readonly stmt: string }> => {
    const entries: Array<{ readonly fnKey: string; readonly stmt: string }> = [];
    for (const stmt of artifact.statements) {
      if (!/^CREATE\s+OR\s+REPLACE\s+FUNCTION\b/i.test(stmt)) continue;
      const fnNameMatch = /^CREATE\s+OR\s+REPLACE\s+FUNCTION\s+("[^"]+"\."[^"]+"|"[^"]+"\.[A-Za-z_][A-Za-z0-9_]*|[A-Za-z_][A-Za-z0-9_.]*)/i.exec(stmt);
      const fnKey = fnNameMatch?.[1]?.replaceAll('"', "").toLowerCase();
      if (fnKey) {
        entries.push({ fnKey, stmt });
      }
    }
    return entries;
  };

  const extractViewEntries = (
    artifact: DataPlaneDdlArtifact,
  ): Array<{ readonly viewKey: string; readonly stmt: string }> => {
    const entries: Array<{ readonly viewKey: string; readonly stmt: string }> = [];
    for (const stmt of artifact.statements) {
      if (!/^CREATE\s+OR\s+REPLACE\s+VIEW\b/i.test(stmt)) continue;
      const viewMatch = /^CREATE\s+OR\s+REPLACE\s+VIEW\s+("[^"]+"\."[^"]+"|[A-Za-z_][A-Za-z0-9_.]*)/i.exec(stmt);
      const viewKey = viewMatch?.[1]?.replaceAll('"', "").toLowerCase();
      if (viewKey) {
        entries.push({ viewKey, stmt });
      }
    }
    return entries;
  };

  const desiredFnKeys = new Set<string>();
  for (const artifact of desired) {
    for (const entry of extractFnEntries(artifact)) {
      desiredFnKeys.add(entry.fnKey);
    }
  }

  const addedArtifactIds: string[] = [];
  const updatedArtifactIds: string[] = [];
  const statements: string[] = [];

  for (const artifact of desired) {
    const isFunctionOrViewBearing =
      artifact.kind === "trigger"
      || (artifact.kind === "outbox" && artifact.id.startsWith("outbox:"))
      || artifact.kind === "hybrid_search"
      || artifact.kind === "soft_delete"
      || artifact.kind === "rebac";

    if (isFunctionOrViewBearing) {
      const fnEntries = extractFnEntries(artifact);
      const viewEntries = extractViewEntries(artifact);
      if (fnEntries.length > 0 || viewEntries.length > 0) {
        const trackedSet = new Set([
          ...fnEntries.map((e) => e.stmt),
          ...viewEntries.map((e) => e.stmt),
        ]);
        const allFnsUnchanged = fnEntries.every(
          ({ fnKey, stmt }) => latestFns.get(fnKey) === normalizeSqlForDiff(stmt),
        );
        const allViewsUnchanged = viewEntries.every(
          ({ viewKey, stmt }) => latestViews.get(viewKey) === normalizeSqlForDiff(stmt),
        );
        const allOtherPresent = artifact.statements
          .filter((s) => !trackedSet.has(s) && !/^DROP\s+(?:TRIGGER|POLICY)\s+IF\s+EXISTS\b/i.test(s))
          .map((s) => normalizeSqlForDiff(s))
          .filter((norm) => norm.length > 0)
          .every((norm) => normalizedCombined.includes(norm));
        if (allFnsUnchanged && allViewsUnchanged && allOtherPresent) {
          continue;
        }

        let isUpdate =
          fnEntries.some(({ fnKey }) => latestFns.has(fnKey))
          || viewEntries.some(({ viewKey }) => latestViews.has(viewKey));
        if (!isUpdate && artifact.kind === "outbox" && artifact.id.startsWith("outbox:")) {
          const dotIdx = artifact.targetTable.indexOf(".");
          const schema = dotIdx > 0 ? artifact.targetTable.slice(0, dotIdx) : "public";
          const table = dotIdx > 0 ? artifact.targetTable.slice(dotIdx + 1) : artifact.targetTable;
          const fnPrefix = `supacloud_outbox_${sanitizeSlug(`${schema}_${table}`)}_`.slice(0, 56);
          const tableOutboxPrefix = `${schema.toLowerCase()}.${fnPrefix}`;
          isUpdate = [...latestFns.keys()].some(
            (existingKey) => existingKey.startsWith(tableOutboxPrefix) && !desiredFnKeys.has(existingKey),
          );
        }

        if (isUpdate) {
          updatedArtifactIds.push(artifact.id);
        } else {
          addedArtifactIds.push(artifact.id);
        }
        statements.push(...artifact.statements);
        continue;
      }
    }

    const allPresent = artifact.statements
      .map((stmt) => normalizeSqlForDiff(stmt))
      .filter((norm) => norm.length > 0)
      .every((norm) => normalizedCombined.includes(norm));
    if (allPresent) continue;

    const isRebacRlsUpdate =
      artifact.kind === "rebac"
      && artifact.id.startsWith("rebac_rls:")
      && normalizedCombined.includes("authorization_allowed_scope_ids");
    if (isRebacRlsUpdate) {
      updatedArtifactIds.push(artifact.id);
    } else {
      addedArtifactIds.push(artifact.id);
    }
    statements.push(...artifact.statements);
  }

  return {
    hasChanges: statements.length > 0,
    addedArtifactIds,
    updatedArtifactIds,
    statements,
    sql: statements.length > 0 ? `${statements.join("\n")}\n` : "",
  };
}
