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
  readonly kind: "storage_bucket_seed" | "realtime_publication" | "replica_identity" | "audit_table" | "trigger";
  readonly targetTable: string;
  readonly signature: string;
  readonly statements: readonly string[];
  readonly sql: string;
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
  readonly tenantColumn?: string;
  readonly updatedAtColumns: readonly string[];
  readonly versionColumns: readonly string[];
  readonly metas: ReadonlyMap<string, readonly string[]>;
}

function stripZModelComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/\/\/[^\n]*/g, "");
}

function parseZModelModelsForDataPlane(zmodelSource: string): readonly ParsedZModelModelMeta[] {
  const clean = stripZModelComments(zmodelSource);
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
    const metas = new Map<string, string[]>();

    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;

      if (/^@@ignore\b/.test(line)) {
        ignored = true;
        continue;
      }
      const schemaMatch = /^@@schema\(\s*"([^"]+)"\s*\)/.exec(line);
      if (schemaMatch) {
        schema = schemaMatch[1]!;
        continue;
      }
      const mapMatch = /^@@map\(\s*"([^"]+)"\s*\)/.exec(line);
      if (mapMatch) {
        table = mapMatch[1]!;
        continue;
      }
      const compoundIdMatch = /^@@id\(\s*\[([^\]]+)\]\s*\)/.exec(line);
      if (compoundIdMatch) {
        for (const token of compoundIdMatch[1]!.split(",")) {
          const trimmed = token.trim();
          if (trimmed) pkFieldNames.push(trimmed);
        }
        continue;
      }
      const metaMatch = /^@@meta\(\s*"([^"]+)"\s*,\s*"((?:[^"\\]|\\.)*)"\s*\)/.exec(line);
      if (metaMatch) {
        const key = metaMatch[1]!;
        const val = metaMatch[2]!.replace(/\\(["\\])/g, "$1");
        const list = metas.get(key) ?? [];
        list.push(val);
        metas.set(key, list);
        continue;
      }
      if (line.startsWith("@@")) continue;

      const fieldMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(\[\]|\?)?(?:\s+(.*))?$/.exec(line);
      if (!fieldMatch) continue;
      const fieldName = fieldMatch[1]!;
      const fieldType = fieldMatch[2]!;
      const modifiers = fieldMatch[3] ?? "";
      const attrs = fieldMatch[4] ?? "";
      if (/@ignore\b/.test(attrs) || /@relation\b/.test(attrs)) continue;

      const colMap = /@map\(\s*"([^"]+)"\s*\)/.exec(attrs);
      const colName = colMap?.[1] ?? fieldName;
      fieldToColumn.set(fieldName, colName);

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
      ...(tenantColumn !== undefined ? { tenantColumn } : {}),
      updatedAtColumns,
      versionColumns,
      metas,
    });
  }

  return results;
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
          `    VALUES ('${escapeSqlLiteral(model.schema)}', '${escapeSqlLiteral(model.table)}', TG_OP, v_pk, v_tenant, v_actor, pg_catalog.to_jsonb(OLD), NULL);`,
          `    RETURN OLD;`,
          `  ELSE`,
          `    v_pk := ${pkNewExpr};`,
          `    v_tenant := COALESCE(${tenantNewExpr}, v_claims ->> 'tenantId', v_claims ->> 'tenant_id');`,
          `    INSERT INTO "public"."supacloud_audit_logs" ("table_schema", "table_name", "operation", "record_pk", "tenant_id", "actor_id", "old_row", "new_row")`,
          `    VALUES ('${escapeSqlLiteral(model.schema)}', '${escapeSqlLiteral(model.table)}', TG_OP, v_pk, v_tenant, v_actor, CASE WHEN TG_OP = 'UPDATE' THEN pg_catalog.to_jsonb(OLD) ELSE NULL END, pg_catalog.to_jsonb(NEW));`,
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
        signature: `audit:v1:${qualified}:${model.pkColumns.join(",")}:${model.tenantColumn ?? ""}`,
        statements,
        sql: `${statements.join("\n")}\n`,
      });
    }
  }

  return {
    ddlArtifacts,
    updatedAtTables,
    optimisticLockTables,
    auditedTables,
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
  const fnRe = /CREATE\s+(?:OR\s+REPLACE\s+)?FUNCTION\s+("[^"]+"\."[^"]+"|[A-Za-z_][A-Za-z0-9_.]*)\s*\(\s*\)[\s\S]*?\$fn\$[\s\S]*?\$fn\$\s*;/gi;
  for (const sql of migrations) {
    for (const match of sql.matchAll(fnRe)) {
      const fnName = match[1]!.replaceAll('"', "").toLowerCase();
      map.set(fnName, normalizeSqlForDiff(match[0]!));
    }
  }
  return map;
}

/**
 * Incrementally diffs desired `DataPlaneDdlArtifact` items (triggers, audit tables,
 * Realtime publications, bucket seeds) against chronological migration files.
 */
export function diffDataPlaneDdlArtifacts(
  desired: readonly DataPlaneDdlArtifact[],
  migrations: readonly string[],
): DataPlaneDdlDiffResult {
  const normalizedCombined = normalizeSqlForDiff(migrations.join("\n"));
  const latestFns = extractLatestFunctionBodies(migrations);

  const addedArtifactIds: string[] = [];
  const updatedArtifactIds: string[] = [];
  const statements: string[] = [];

  for (const artifact of desired) {
    if (artifact.kind === "trigger") {
      const fnStmt = artifact.statements.find((s) => /^CREATE\s+OR\s+REPLACE\s+FUNCTION\b/i.test(s));
      const fnNameMatch = fnStmt
        ? /^CREATE\s+OR\s+REPLACE\s+FUNCTION\s+("[^"]+"\."[^"]+"|[A-Za-z_][A-Za-z0-9_.]*)/i.exec(fnStmt)
        : null;
      const fnKey = fnNameMatch?.[1]?.replaceAll('"', "").toLowerCase();
      if (fnKey && fnStmt) {
        const desiredNorm = normalizeSqlForDiff(fnStmt);
        const existingNorm = latestFns.get(fnKey);
        const allOtherPresent = artifact.statements
          .filter((s) => s !== fnStmt && !/^DROP\s+TRIGGER\s+IF\s+EXISTS\b/i.test(s))
          .every((s) => normalizedCombined.includes(normalizeSqlForDiff(s)));
        if (existingNorm === desiredNorm && allOtherPresent) {
          continue;
        }
        if (existingNorm !== undefined) {
          updatedArtifactIds.push(artifact.id);
        } else {
          addedArtifactIds.push(artifact.id);
        }
        statements.push(...artifact.statements);
        continue;
      }
    }

    const allPresent = artifact.statements.every((stmt) =>
      normalizedCombined.includes(normalizeSqlForDiff(stmt)),
    );
    if (allPresent) continue;

    addedArtifactIds.push(artifact.id);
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
