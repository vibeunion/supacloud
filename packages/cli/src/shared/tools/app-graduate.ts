import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { deliveryHostScaffold } from "./app-starter-templates";
import starterMetadata from "./starter-metadata.json" with { type: "json" };

export interface AppGraduateInput {
    readonly root: string;
    readonly target?: string;
    readonly dryRun?: boolean;
    readonly force?: boolean;
    readonly promoteCandidates?: boolean;
}

export interface AppGraduateResult {
    readonly ok: boolean;
    readonly target: "managed-pg";
    readonly dryRun: boolean;
    readonly written: readonly string[];
    readonly promotedMigrations: readonly string[];
    readonly warnings: readonly string[];
    readonly nextSteps: readonly string[];
}

function buildServeManagedEntry(): string {
    return `import {
  createManagedDeliveryHost,
  createSupabaseAuthAuthority,
} from "../src/delivery-host";
import type {
  ModelHostDatabaseFacade,
  ModelHostPool,
  ModelHostPrincipal,
} from "@supacloud/elysia";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(\`Missing required environment variable: \${name}\`);
  }
  return value;
}

async function main(): Promise<void> {
  const databaseUrl = requireEnv("DATABASE_URL");
  const supabaseUrl = requireEnv("SUPABASE_URL");
  const anonKey = requireEnv("SUPABASE_ANON_KEY");
  const requiredRole = process.env["APP_DB_ROLE"]?.trim() || "app_user";
  const port = Number(process.env["PORT"] ?? "3000");

  // Resolve managed PostgreSQL dependencies at runtime so strict pre-graduation
  // checks pass prior to running \`bun install && bun run db:generate\`.
  const bunModuleName: string = "bun";
  const bunMod: unknown = await import(bunModuleName);
  const SqlCtor = isRecord(bunMod) ? bunMod["SQL"] : undefined;
  if (typeof SqlCtor !== "function") {
    throw new Error("Bun.SQL runtime is required for scripts/serve-managed.ts");
  }
  const poolInstance: unknown = Reflect.construct(SqlCtor, [databaseUrl]);
  const pool = poolInstance as ModelHostPool;

  const zenstackPkg: string = "@supacloud/db-zenstack";
  const zenstackMod: unknown = await import(zenstackPkg);
  const createDbFn = isRecord(zenstackMod) ? zenstackMod["createPostgresModelDatabase"] : undefined;
  if (typeof createDbFn !== "function") {
    throw new Error("Missing @supacloud/db-zenstack. Run \`bun install\` first.");
  }

  const schemaModulePath: string = "../zenstack/generated/schema.js";
  const schemaMod: unknown = await import(schemaModulePath);
  const schema = isRecord(schemaMod) ? schemaMod["schema"] : undefined;
  if (!schema) {
    throw new Error("Missing zenstack/generated/schema. Run \`bun run db:generate\` first.");
  }

  const database = Reflect.apply(createDbFn, undefined, [
    schema,
    pool,
    { fixPostgresTimezone: false, bindJwtClaims: true },
  ]) as ModelHostDatabaseFacade<ModelHostPrincipal>;

  const authority = createSupabaseAuthAuthority({ supabaseUrl, anonKey });
  const host = await createManagedDeliveryHost({
    database,
    pool,
    authority,
    requiredRole,
  });

  const server = Bun.serve({
    port,
    fetch: (req) => host.app.handle(req),
  });
  console.log(\`[supacloud] managed-pg host listening on \${server.url.origin}\`);

  const shutdown = async () => {
    server.stop(true);
    await host.dispose();
    process.exit(0);
  };
  process.once("SIGTERM", () => void shutdown());
  process.once("SIGINT", () => void shutdown());
}

if (import.meta.main) {
  await main();
}

export { main as startManagedServer };
export type { ModelHostDatabaseFacade, ModelHostPool, ModelHostPrincipal };
`;
}

function buildSeedManagedEntry(): string {
    return `function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function requireEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(\`Missing required environment variable: \${name}\`);
  }
  return value;
}

interface SqlClient {
  unsafe(query: string, params?: readonly unknown[]): Promise<unknown>;
  close?(): Promise<void>;
}

async function main(): Promise<void> {
  const databaseUrl = requireEnv("DATABASE_URL");
  const roleName = process.env["APP_DB_ROLE"]?.trim() || "app_user";
  if (!/^[a-z_][a-z0-9_]*$/.test(roleName)) {
    throw new Error(\`Invalid APP_DB_ROLE identifier: \${JSON.stringify(roleName)}\`);
  }
  const rolePassword = process.env["APP_DB_PASSWORD"]?.trim();

  const bunModuleName: string = "bun";
  const bunMod: unknown = await import(bunModuleName);
  const SqlCtor = isRecord(bunMod) ? bunMod["SQL"] : undefined;
  if (typeof SqlCtor !== "function") {
    throw new Error("Bun.SQL runtime is required for scripts/seed-managed.ts");
  }
  const sql = Reflect.construct(SqlCtor, [databaseUrl]) as SqlClient;
  try {
    const quotedRole = \`"\${roleName}"\`;
    const pwdClause = rolePassword
      ? \` PASSWORD '\${rolePassword.replaceAll("'", "''")}'\`
      : "";
    await sql.unsafe(\`DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '\${roleName}') THEN
    EXECUTE 'CREATE ROLE \${quotedRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT\${pwdClause}';
  ELSE
    EXECUTE 'ALTER ROLE \${quotedRole} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT\${pwdClause}';
  END IF;
END $$;\`);
    await sql.unsafe(\`GRANT USAGE ON SCHEMA public TO \${quotedRole};\`);
    await sql.unsafe(\`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO \${quotedRole};\`);
    await sql.unsafe(\`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO \${quotedRole};\`);
    await sql.unsafe(\`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO \${quotedRole};\`);
    console.log(\`[supacloud] Provisioned non-superuser role \${roleName} and schema grants.\`);
  } finally {
    await sql.close?.();
  }

  const supabaseUrl = process.env["SUPABASE_URL"]?.trim().replace(/\\/+$/, "");
  const serviceKey = process.env["SUPABASE_SERVICE_ROLE_KEY"]?.trim();
  if (supabaseUrl && serviceKey) {
    const tenantId = process.env["SEED_TENANT_ID"]?.trim() || "tenant-a";
    const ownerEmail = process.env["SEED_OWNER_EMAIL"]?.trim() || "owner@example.com";
    const res = await fetch(\`\${supabaseUrl}/auth/v1/admin/users\`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        apikey: serviceKey,
        authorization: \`Bearer \${serviceKey}\`,
      },
      body: JSON.stringify({
        email: ownerEmail,
        email_confirm: true,
        app_metadata: { tenant_id: tenantId, permissions: ["*"] },
      }),
    });
    if (res.ok || res.status === 422) {
      console.log(\`[supacloud] Auth admin user check complete for \${ownerEmail} (HTTP \${res.status}).\`);
    } else {
      throw new Error(\`Failed seeding user \${ownerEmail}: HTTP \${res.status}\`);
    }
  }
}

if (import.meta.main) {
  await main();
}

export { main as seedManagedEnvironment };
`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value);
}

function normalizeQualifiedTable(schemaPart: string | undefined, tablePart: string): string {
    const schema = (schemaPart || "public").replaceAll('"', "").trim().toLowerCase();
    const table = tablePart.replaceAll('"', "").trim().toLowerCase();
    return `${schema}.${table}`;
}

function extractCreatedTables(sql: string): Set<string> {
    const tables = new Set<string>();
    const regex = /\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?(?:"([A-Za-z_][A-Za-z0-9_]*)"|([A-Za-z_][A-Za-z0-9_]*))(?:\s*\.\s*(?:"([A-Za-z_][A-Za-z0-9_]*)"|([A-Za-z_][A-Za-z0-9_]*)))?/gi;
    for (const m of sql.matchAll(regex)) {
        const first = m[1] ?? m[2];
        const second = m[3] ?? m[4];
        if (!first) continue;
        tables.add(second ? normalizeQualifiedTable(first, second) : normalizeQualifiedTable("public", first));
    }
    return tables;
}

function extractReferencedTables(sql: string): Set<string> {
    const refs = new Set<string>();
    const regex = /\breferences\s+(?:"([A-Za-z_][A-Za-z0-9_]*)"|([A-Za-z_][A-Za-z0-9_]*))(?:\s*\.\s*(?:"([A-Za-z_][A-Za-z0-9_]*)"|([A-Za-z_][A-Za-z0-9_]*)))?/gi;
    for (const m of sql.matchAll(regex)) {
        const first = m[1] ?? m[2];
        const second = m[3] ?? m[4];
        if (!first) continue;
        refs.add(second ? normalizeQualifiedTable(first, second) : normalizeQualifiedTable("public", first));
    }
    return refs;
}

interface CandidateSqlSpec {
    readonly filename: string;
    readonly slug: string;
    readonly sql: string;
    readonly createdTables: ReadonlySet<string>;
    readonly referencedTables: ReadonlySet<string>;
}

function sortCandidatesParentFirst(candidates: readonly CandidateSqlSpec[]): CandidateSqlSpec[] {
    const remaining = [...candidates].sort((a, b) => a.filename.localeCompare(b.filename));
    const ordered: CandidateSqlSpec[] = [];
    const createdSoFar = new Set<string>();
    const pendingTables = new Set<string>();
    for (const item of remaining) {
        for (const table of item.createdTables) pendingTables.add(table);
    }
    while (remaining.length > 0) {
        let pickIdx = remaining.findIndex((item) => {
            for (const ref of item.referencedTables) {
                if (item.createdTables.has(ref)) continue;
                if (pendingTables.has(ref) && !createdSoFar.has(ref)) {
                    return false;
                }
            }
            return true;
        });
        if (pickIdx === -1) pickIdx = 0;
        const [chosen] = remaining.splice(pickIdx, 1);
        if (chosen) {
            ordered.push(chosen);
            for (const table of chosen.createdTables) {
                createdSoFar.add(table);
            }
        }
    }
    return ordered;
}

function parseUtcTimestamp14(stamp: string): number | null {
    if (!/^\d{14}$/.test(stamp)) return null;
    const year = Number(stamp.slice(0, 4));
    const month = Number(stamp.slice(4, 6)) - 1;
    const day = Number(stamp.slice(6, 8));
    const hour = Number(stamp.slice(8, 10));
    const minute = Number(stamp.slice(10, 12));
    const second = Number(stamp.slice(12, 14));
    const ms = Date.UTC(year, month, day, hour, minute, second);
    return Number.isNaN(ms) ? null : ms;
}

function formatUtcTimestamp14(ms: number): string {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
}

/**
 * Prepares a local Lite / minimal project for managed PostgreSQL deployment by
 * generating `src/delivery-host.ts` and `scripts/serve-managed.ts` and adding
 * `@supacloud/db-zenstack` + `db:generate` / `serve:managed` scripts to `package.json`.
 */
export async function graduateAppProject(input: AppGraduateInput): Promise<AppGraduateResult> {
    const root = resolve(input.root);
    const target = input.target?.trim() || "managed-pg";
    if (target !== "managed-pg") {
        throw new Error(`Unsupported graduate target: ${JSON.stringify(input.target)}. Expected "managed-pg".`);
    }

    const pkgPath = resolve(root, "package.json");
    if (!existsSync(pkgPath)) {
        throw new Error(`package.json not found in ${root}`);
    }

    const dryRun = input.dryRun === true;
    const force = input.force === true;
    const promoteCandidates = input.promoteCandidates === true;
    const warnings: string[] = [];
    const written: string[] = [];
    const promotedMigrations: string[] = [];

    const zmodelPath = resolve(root, "zenstack/schema.zmodel");
    if (!existsSync(zmodelPath)) {
        warnings.push("zenstack/schema.zmodel not found; create models before running `bun run db:generate`.");
    }

    const migrationsDir = resolve(root, "supabase/migrations");
    const existingMigrationTables = new Set<string>();
    let maxTimestampMs = Date.now();
    if (existsSync(migrationsDir)) {
        const migrationFiles = (await readdir(migrationsDir)).filter((f) => f.endsWith(".sql")).sort();
        for (const file of migrationFiles) {
            const stampMatch = /^(\d{14})_/.exec(file);
            if (stampMatch?.[1]) {
                const parsedMs = parseUtcTimestamp14(stampMatch[1]);
                if (parsedMs !== null && parsedMs >= maxTimestampMs) {
                    maxTimestampMs = parsedMs + 1000;
                }
            }
            const sql = await readFile(resolve(migrationsDir, file), "utf8");
            for (const t of extractCreatedTables(sql)) {
                existingMigrationTables.add(t);
            }
        }
    }

    const candidatesDir = resolve(root, "db/migration-candidates");
    if (existsSync(candidatesDir)) {
        const candidateSqls = (await readdir(candidatesDir)).filter((f) => f.endsWith(".sql")).sort();
        const candidateSpecs: CandidateSqlSpec[] = [];
        for (const filename of candidateSqls) {
            const sql = await readFile(resolve(candidatesDir, filename), "utf8");
            const createdTables = extractCreatedTables(sql);
            const alreadyApplied = createdTables.size > 0
                && [...createdTables].every((t) => existingMigrationTables.has(t));
            if (alreadyApplied) continue;
            candidateSpecs.push({
                filename,
                slug: filename.replace(/\.sql$/i, "").replace(/[^A-Za-z0-9_]+/g, "_").replace(/^_+|_+$/g, "") || "candidate",
                sql,
                createdTables,
                referencedTables: extractReferencedTables(sql),
            });
        }
        if (candidateSpecs.length > 0) {
            if (promoteCandidates) {
                const ordered = sortCandidatesParentFirst(candidateSpecs);
                for (let idx = 0; idx < ordered.length; idx += 1) {
                    const spec = ordered[idx]!;
                    const ts = formatUtcTimestamp14(maxTimestampMs + idx * 1000);
                    const relMigPath = `supabase/migrations/${ts}_promote_${spec.slug}.sql`;
                    promotedMigrations.push(relMigPath);
                    written.push(relMigPath);
                    if (!dryRun) {
                        await mkdir(migrationsDir, { recursive: true });
                        const promotedBody = `-- Promoted from db/migration-candidates/${spec.filename}\n${spec.sql.trimEnd()}\n`;
                        await writeFile(resolve(root, relMigPath), promotedBody, "utf8");
                    }
                }
            } else {
                warnings.push(
                    `${candidateSpecs.length} unpromoted migration candidate(s) remain in db/migration-candidates/; pass --promote-candidates or run \`supacloud app schema-diff --write\` before deploying.`,
                );
            }
        }
    }

    const pkgRaw = await readFile(pkgPath, "utf8");
    const parsedPkg: unknown = JSON.parse(pkgRaw);
    if (!isPlainObject(parsedPkg)) {
        throw new Error("package.json must contain a JSON object");
    }
    const appName = typeof parsedPkg["name"] === "string" && parsedPkg["name"].trim()
        ? parsedPkg["name"].trim()
        : "app";

    const zenstackVersion = (() => {
        const pkgs: unknown = (starterMetadata as { packages?: Record<string, { version?: unknown }> }).packages;
        if (isPlainObject(pkgs)) {
            const dbZenstack = pkgs["db-zenstack"];
            if (isPlainObject(dbZenstack) && typeof dbZenstack["version"] === "string") {
                return `^${dbZenstack["version"]}`;
            }
        }
        return "^0.2.1";
    })();

    const scriptsObj = isPlainObject(parsedPkg["scripts"]) ? { ...parsedPkg["scripts"] } : {};
    const depsObj = isPlainObject(parsedPkg["dependencies"]) ? { ...parsedPkg["dependencies"] } : {};
    let pkgChanged = false;
    if (typeof depsObj["@supacloud/db-zenstack"] !== "string") {
        depsObj["@supacloud/db-zenstack"] = zenstackVersion;
        pkgChanged = true;
    }
    if (typeof scriptsObj["db:generate"] !== "string") {
        scriptsObj["db:generate"] = "bunx zenstack generate";
        pkgChanged = true;
    }
    if (typeof scriptsObj["serve:managed"] !== "string") {
        scriptsObj["serve:managed"] = "bun --no-env-file scripts/environment.ts production bun scripts/serve-managed.ts";
        pkgChanged = true;
    }
    if (typeof scriptsObj["seed:managed"] !== "string") {
        scriptsObj["seed:managed"] = "bun --no-env-file scripts/environment.ts production bun scripts/seed-managed.ts";
        pkgChanged = true;
    }
    if (pkgChanged) {
        written.push("package.json");
        if (!dryRun) {
            const updatedPkg = {
                ...parsedPkg,
                scripts: scriptsObj,
                dependencies: depsObj,
            };
            await writeFile(pkgPath, `${JSON.stringify(updatedPkg, null, 2)}\n`, "utf8");
        }
    }

    const deliveryRel = "src/delivery-host.ts";
    const deliveryAbs = resolve(root, deliveryRel);
    if (!existsSync(deliveryAbs) || force) {
        written.push(deliveryRel);
        if (!dryRun) {
            await mkdir(dirname(deliveryAbs), { recursive: true });
            await writeFile(deliveryAbs, deliveryHostScaffold(appName), "utf8");
        }
    }

    const serveManagedRel = "scripts/serve-managed.ts";
    const serveManagedAbs = resolve(root, serveManagedRel);
    if (!existsSync(serveManagedAbs) || force) {
        written.push(serveManagedRel);
        if (!dryRun) {
            await mkdir(dirname(serveManagedAbs), { recursive: true });
            await writeFile(serveManagedAbs, buildServeManagedEntry(), "utf8");
        }
    }

    const seedManagedRel = "scripts/seed-managed.ts";
    const seedManagedAbs = resolve(root, seedManagedRel);
    if (!existsSync(seedManagedAbs) || force) {
        written.push(seedManagedRel);
        if (!dryRun) {
            await mkdir(dirname(seedManagedAbs), { recursive: true });
            await writeFile(seedManagedAbs, buildSeedManagedEntry(), "utf8");
        }
    }

    return {
        ok: true,
        target: "managed-pg",
        dryRun,
        written,
        promotedMigrations,
        warnings,
        nextSteps: [
            "bun install",
            "bun run db:generate",
            ...(promoteCandidates ? [] : ["supacloud app graduate --promote-candidates"]),
            "DATABASE_URL=... bun run seed:managed",
            "supacloud app preflight",
            "DATABASE_URL=... SUPABASE_URL=... SUPABASE_ANON_KEY=... bun run serve:managed",
        ],
    };
}
