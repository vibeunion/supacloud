import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createMigrationImportPlan, writeMigrationImportPlan } from "./migration-import";
import { registerDatabaseTools } from "./database-tools";
import type { ToolInvocation } from "../tool-server";

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(temporary.splice(0).map(path => rm(path, { recursive: true, force: true })));
});

test("imports Nhost SQL without replacing Supabase migration or pg_graphql contracts", () => {
  const plan = createMigrationImportPlan({ source: "nhost", metadata: undefined });
  expect(plan.compatibility).toEqual({ supabase_migrations: true, pg_graphql: "preserved", rls: "manual_review" });
  expect(plan.warnings[0]).toContain("Nhost Auth");
});

test("turns Hasura table metadata into a reviewable RLS migration", () => {
  const plan = createMigrationImportPlan({
    source: "hasura",
    metadata: { sources: [{ tables: [{ table: { schema: "public", name: "todos" } }] }] },
  });
  expect(plan.files[0]).toMatchObject({ source: "hasura-metadata", name: "hasura_rls_review" });
  expect(plan.files[0]?.sql).toContain('ALTER TABLE "public"."todos" ENABLE ROW LEVEL SECURITY;');
  expect(plan.warnings.join("\n")).toContain("USING/WITH CHECK");
});

test("exports Hasura application primitives into a non-executable review artifact", () => {
  const plan = createMigrationImportPlan({
    source: "hasura",
    metadata: {
      actions: [{ name: "send_email" }],
      remote_schemas: [{ name: "billing", definition: { url: "https://billing.invalid/graphql" } }],
      sources: [{ tables: [{ event_triggers: [{ name: "orders_changed" }] }] }],
    },
  });
  const review = plan.files.find(file => file.source === "hasura-application-review");
  expect(review?.sql).toContain("SUPACLOUD IMPORT REVIEW ONLY");
  expect(review?.sql).toContain("send_email");
  expect(review?.sql).toContain("orders_changed");
  expect(review?.sql).not.toContain("CREATE FUNCTION");
  expect(plan.warnings.join("\n")).toContain("explicit SupaCloud Function/Event mapping");
});

test("writes an import plan only when explicitly requested and never applies SQL", async () => {
  const directory = await mkdtemp(join(tmpdir(), "migration-import-"));
  temporary.push(directory);
  const plan = createMigrationImportPlan({
    source: "hasura",
    metadata: { sources: [{ tables: [{ table: { schema: "public", name: "todos" } }] }] },
  });
  const output = join(directory, "supabase", "migrations");
  const written = await writeMigrationImportPlan(plan, output);
  expect(written).toHaveLength(1);
  expect(await readFile(written[0]!, "utf8")).toContain("ENABLE ROW LEVEL SECURITY");
  await expect(writeMigrationImportPlan(plan, output)).rejects.toThrow();
});

test("plans CSV import with field mapping, type validation, SQL output, and report", async () => {
  const directory = await mkdtemp(join(tmpdir(), "migration-import-csv-"));
  temporary.push(directory);
  const csvPath = join(directory, "customers.csv");
  const mappingPath = join(directory, "mapping.json");
  await writeFile(
    csvPath,
    "customer_id,full_name,active,created_at\n42,\"O'Reilly, Ann\",yes,2026-01-02T03:04:05Z\n",
    "utf8",
  );
  await writeFile(
    mappingPath,
    JSON.stringify({
      schema: "public",
      table: "customers",
      columns: [
        { source: "customer_id", target: "id", type: "bigint", primary_key: true },
        { source: "full_name", target: "full_name", type: "text", required: true, max_length: 80 },
        { source: "active", target: "active", type: "boolean", required: true },
        { source: "created_at", target: "created_at", type: "timestamptz" },
      ],
    }),
    "utf8",
  );
  const plan = createMigrationImportPlan({ source: "csv", importFile: csvPath, mappingFile: mappingPath });
  expect(plan.errors).toEqual([]);
  expect(plan.report?.rows_valid).toBe(1);
  expect(plan.report?.rows_rejected).toBe(0);
  expect(plan.files[0]?.sql).toContain('CREATE TABLE IF NOT EXISTS "public"."customers"');
  expect(plan.files[0]?.sql).toContain('"full_name" text NOT NULL');
  expect(plan.files[0]?.sql).toContain('"created_at" timestamp with time zone');
  expect(plan.files[0]?.sql).toContain("PRIMARY KEY (\"id\")");
  expect(plan.files[0]?.sql).toContain(
    "INSERT INTO \"public\".\"customers\" (\"id\", \"full_name\", \"active\", \"created_at\") VALUES (42, 'O''Reilly, Ann', TRUE, '2026-01-02T03:04:05Z');",
  );
  const output = join(directory, "migrations");
  const written = await writeMigrationImportPlan(plan, output);
  expect(written).toHaveLength(2);
  const report = JSON.parse(await readFile(join(output, "migration-import-report.json"), "utf8")) as {
    source: string;
    rows_valid: number;
  };
  expect(report.source).toBe("csv");
  expect(report.rows_valid).toBe(1);
});

test("blocks CSV imports with validation errors and writes only a redacted error report", async () => {
  const directory = await mkdtemp(join(tmpdir(), "migration-import-csv-errors-"));
  temporary.push(directory);
  const csvPath = join(directory, "customers.csv");
  const mappingPath = join(directory, "mapping.json");
  await writeFile(
    csvPath,
    "id,email\nnot-an-int,secret@example.com\nextra,row,columns\n",
    "utf8",
  );
  await writeFile(
    mappingPath,
    JSON.stringify({
      table: "customers",
      columns: [
        { source: "id", target: "id", type: "integer", required: true },
        { source: "email", target: "email", type: "text", required: true },
      ],
    }),
    "utf8",
  );
  const plan = createMigrationImportPlan({ source: "csv", importFile: csvPath, mappingFile: mappingPath });
  expect(plan.files).toEqual([]);
  expect(plan.errors.map((issue) => issue.code)).toEqual(
    expect.arrayContaining(["invalid_integer", "column_count_mismatch"]),
  );
  expect(JSON.stringify(plan.errors)).not.toContain("secret@example.com");
  const output = join(directory, "migrations");
  const written = await writeMigrationImportPlan(plan, output);
  expect(written).toHaveLength(1);
  expect(written[0]?.endsWith("migration-import-report.json")).toBe(true);
  const report = JSON.parse(await readFile(written[0]!, "utf8")) as {
    rows_rejected: number;
    issues: unknown[];
  };
  expect(report.rows_rejected).toBe(2);
  expect(report.issues.length).toBeGreaterThan(0);
});

test("plans MySQL DDL imports with type mapping, warnings, and skipped INSERT notices", async () => {
  const directory = await mkdtemp(join(tmpdir(), "migration-import-mysql-"));
  temporary.push(directory);
  const sqlPath = join(directory, "orders.sql");
  await writeFile(
    sqlPath,
    [
      "/*!40101 SET NAMES utf8mb4 */;",
      "CREATE TABLE `orders` (",
      "  `id` bigint(20) unsigned NOT NULL AUTO_INCREMENT,",
      "  `customer_email` varchar(255) NOT NULL DEFAULT '',",
      "  `status` enum('new','paid') NOT NULL DEFAULT 'new',",
      "  `total` decimal(10,2) NOT NULL DEFAULT 0.00,",
      "  `is_paid` tinyint(1) NOT NULL DEFAULT 0,",
      "  `created_at` datetime NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,",
      "  `notes` text COMMENT 'it''s a note',",
      "  PRIMARY KEY (`id`),",
      "  UNIQUE KEY `uq_email` (`customer_email`),",
      "  KEY `idx_created` (`created_at`),",
      "  CONSTRAINT `fk_customer` FOREIGN KEY (`id`) REFERENCES `customers` (`id`)",
      ") ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;",
      "INSERT INTO `orders` VALUES (1,'a@example.com','new',12.50,0,NOW(),NULL);",
    ].join("\n"),
    "utf8",
  );
  const plan = createMigrationImportPlan({ source: "mysql", importFile: sqlPath });
  expect(plan.errors).toEqual([]);
  expect(plan.report?.insert_statements_skipped).toBe(1);
  const sql = plan.files[0]?.sql ?? "";
  expect(sql).toContain('CREATE TABLE IF NOT EXISTS "public"."orders"');
  expect(sql).toContain('"id" bigint NOT NULL GENERATED BY DEFAULT AS IDENTITY');
  expect(sql).toContain("\"customer_email\" varchar(255) NOT NULL DEFAULT ''");
  expect(sql).toContain("\"status\" text NOT NULL DEFAULT 'new'");
  expect(sql).toContain('"total" numeric(10,2) NOT NULL DEFAULT 0.00');
  expect(sql).toContain('"is_paid" boolean NOT NULL DEFAULT FALSE');
  expect(sql).toContain('"created_at" timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP');
  expect(sql).toContain('PRIMARY KEY ("id")');
  expect(sql).toContain('CONSTRAINT "uq_email" UNIQUE ("customer_email")');
  expect(sql).toContain('CREATE INDEX "idx_created" ON "public"."orders" ("created_at");');
  expect(sql).toContain('CONSTRAINT "fk_customer" FOREIGN KEY ("id") REFERENCES "customers" ("id")');
  expect(plan.warnings.join("\n")).toContain("mysql_unsigned_type");
  expect(plan.warnings.join("\n")).toContain("mysql_enum_as_text");
  expect(plan.warnings.join("\n")).toContain("mysql_inserts_skipped");
});

test("blocks MySQL DDL imports with unsupported column types", async () => {
  const directory = await mkdtemp(join(tmpdir(), "migration-import-mysql-errors-"));
  temporary.push(directory);
  const sqlPath = join(directory, "places.sql");
  await writeFile(sqlPath, "CREATE TABLE `places` (`id` int NOT NULL, `shape` geometry NOT NULL);\n", "utf8");
  const plan = createMigrationImportPlan({ source: "mysql", importFile: sqlPath });
  expect(plan.files).toEqual([]);
  expect(plan.errors.map((issue) => issue.code)).toContain("unsupported_mysql_type");
});

test("copies SQL input verbatim into the migration plan with review warning", async () => {
  const directory = await mkdtemp(join(tmpdir(), "migration-import-sql-"));
  temporary.push(directory);
  const sqlPath = join(directory, "001_schema.sql");
  await writeFile(sqlPath, "CREATE TABLE public.notes (id bigint PRIMARY KEY);\n", "utf8");
  const plan = createMigrationImportPlan({ source: "sql", importFile: sqlPath });
  expect(plan.errors).toEqual([]);
  expect(plan.files).toEqual([{
    file: "001_schema.sql",
    name: "001_schema",
    sql: "CREATE TABLE public.notes (id bigint PRIMARY KEY);\n",
    source: "sql",
  }]);
  expect(plan.warnings.join("\n")).toContain("sql_copied_for_review");
});

test("handles complex MySQL DDL indexes, unnamed foreign keys, enums with parens, bit defaults, and cross-table index collisions", async () => {
  const directory = await mkdtemp(join(tmpdir(), "migration-import-mysql-complex-"));
  temporary.push(directory);
  const sqlPath = join(directory, "schema.sql");
  await writeFile(
    sqlPath,
    [
      "CREATE TABLE `orders` (",
      "  `id` bigint NOT NULL DEFAULT 1 AUTO_INCREMENT,",
      "  `user_id` bigint NOT NULL,",
      "  `customer_email` varchar(255) NOT NULL,",
      "  `status` enum('new (draft)','paid') NOT NULL DEFAULT 'new (draft)',",
      "  `weight` double precision NOT NULL DEFAULT 0.5,",
      "  `is_archived` bit(1) NOT NULL DEFAULT b'0',",
      "  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),",
      "  CONSTRAINT `uq_orders_email` UNIQUE (`customer_email`),",
      "  PRIMARY KEY (`id`),",
      "  KEY `idx_email` (`customer_email`(191), `created_at` DESC) USING BTREE,",
      "  KEY `user_id` (`user_id`),",
      "  FOREIGN KEY (`user_id`) REFERENCES `legacy_db`.`users` (`id`) ON DELETE CASCADE",
      ") ENGINE=InnoDB;",
      "CREATE TABLE `invoices` (",
      "  `id` bigint NOT NULL PRIMARY KEY,",
      "  `user_id` bigint NOT NULL,",
      "  KEY `user_id` (`user_id`),",
      "  CHECK (`user_id` > 0)",
      ") ENGINE=InnoDB;",
    ].join("\n"),
    "utf8",
  );
  const plan = createMigrationImportPlan({ source: "mysql", importFile: sqlPath });
  expect(plan.errors).toEqual([]);
  const sql = plan.files[0]?.sql ?? "";
  expect(sql).toContain('"id" bigint NOT NULL GENERATED BY DEFAULT AS IDENTITY');
  expect(sql).not.toContain("DEFAULT 1 GENERATED BY DEFAULT AS IDENTITY");
  expect(sql).toContain("\"status\" text NOT NULL DEFAULT 'new (draft)'");
  expect(sql).toContain('"weight" double precision NOT NULL DEFAULT 0.5');
  expect(sql).toContain('"is_archived" boolean NOT NULL DEFAULT FALSE');
  expect(sql).toContain('"created_at" timestamp(6) NOT NULL DEFAULT CURRENT_TIMESTAMP');
  expect(sql).toContain('CONSTRAINT "uq_orders_email" UNIQUE ("customer_email")');
  expect(sql).toContain('CREATE INDEX "idx_email" ON "public"."orders" ("customer_email", "created_at");');
  expect(sql).toContain('FOREIGN KEY ("user_id") REFERENCES "users" ("id") ON DELETE CASCADE');
  expect(sql).toContain('CREATE INDEX "user_id" ON "public"."orders" ("user_id");');
  expect(sql).toContain('CREATE INDEX "invoices_user_id" ON "public"."invoices" ("user_id");');
  const warnings = plan.warnings.join("\n");
  expect(warnings).toContain("mysql_index_prefix_ignored");
  expect(warnings).toContain("mysql_index_renamed");
  expect(warnings).toContain("mysql_check_constraint_skipped");
  expect(warnings).toContain("mysql_database_prefix_stripped");
});

test("handles CSV mapping without columns, timestamp offsets, integer normalization, and edge-case validation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "migration-import-csv-edge-"));
  temporary.push(directory);

  // Mapping omitting `columns` should infer text columns from CSV header.
  const inferredCsv = join(directory, "inferred.csv");
  const inferredMapping = join(directory, "inferred.json");
  await writeFile(inferredCsv, "id,note\n1,hello\n2,NULL\n", "utf8");
  await writeFile(inferredMapping, JSON.stringify({ table: "customers", null_value: "NULL" }), "utf8");
  const inferredPlan = createMigrationImportPlan({
    source: "csv",
    importFile: inferredCsv,
    mappingFile: inferredMapping,
  });
  expect(inferredPlan.errors).toEqual([]);
  expect(inferredPlan.warnings.join("\n")).toContain("inferred_mapping");
  expect(inferredPlan.files[0]?.sql).toContain('INSERT INTO "public"."customers" ("id", "note") VALUES (\'2\', NULL);');

  // PostgreSQL two-digit timezone offset and integer unary +/- normalization.
  const tzCsv = join(directory, "events.csv");
  const tzMapping = join(directory, "events.json");
  await writeFile(tzCsv, "seq,zero,at\n+42,-0,2026-01-02 03:04:05+08\n", "utf8");
  await writeFile(
    tzMapping,
    JSON.stringify({
      table: "events",
      columns: [
        { source: "seq", target: "seq", type: "integer", required: true },
        { source: "zero", target: "zero", type: "integer", required: true },
        { source: "at", target: "at", type: "timestamptz", required: true },
      ],
    }),
    "utf8",
  );
  const tzPlan = createMigrationImportPlan({ source: "csv", importFile: tzCsv, mappingFile: tzMapping });
  expect(tzPlan.errors).toEqual([]);
  expect(tzPlan.files[0]?.sql).toContain("VALUES (42, 0, '2026-01-02 03:04:05+08');");

  // Single-column CSV quoted empty string "" must not be skipped as a blank row.
  const singleColCsv = join(directory, "single.csv");
  const singleColMapping = join(directory, "single.json");
  await writeFile(singleColCsv, "email\n\"\"\n", "utf8");
  await writeFile(
    singleColMapping,
    JSON.stringify({
      table: "users",
      columns: [{ source: "email", target: "email", type: "text", required: true }],
    }),
    "utf8",
  );
  const singlePlan = createMigrationImportPlan({
    source: "csv",
    importFile: singleColCsv,
    mappingFile: singleColMapping,
  });
  expect(singlePlan.errors.map((issue) => issue.code)).toContain("missing_required");

  // Unexpected characters after a closing quote must fail parsing.
  const badQuoteCsv = join(directory, "bad-quote.csv");
  await writeFile(badQuoteCsv, "a,b\n\"abc\"def,1\n", "utf8");
  const badQuotePlan = createMigrationImportPlan({ source: "csv", importFile: badQuoteCsv });
  expect(badQuotePlan.errors.map((issue) => issue.code)).toContain("invalid_csv");

  // Duplicate headers must not echo raw cell contents (e.g. secret value if headerless CSV).
  const dupHeaderCsv = join(directory, "dup.csv");
  await writeFile(dupHeaderCsv, "secret_token,secret_token\n1,2\n", "utf8");
  const dupPlan = createMigrationImportPlan({ source: "csv", importFile: dupHeaderCsv });
  expect(dupPlan.errors.map((issue) => issue.code)).toContain("duplicate_header");
  expect(JSON.stringify(dupPlan.errors)).not.toContain("secret_token");

  // Dotfile SQL basename must fall back to imported_sql.sql instead of emitting a hidden file.
  const dotSql = join(directory, ".hidden.sql");
  await writeFile(dotSql, "SELECT 1;\n", "utf8");
  const dotPlan = createMigrationImportPlan({ source: "sql", importFile: dotSql });
  expect(dotPlan.files[0]?.file).toBe("imported_sql.sql");
});

test("exposes migration_import in database localOnly offline mode and flags isError on validation errors", async () => {
  const directory = await mkdtemp(join(tmpdir(), "migration-import-localonly-"));
  temporary.push(directory);
  const validSql = join(directory, "ok.sql");
  const invalidCsv = join(directory, "bad.csv");
  await writeFile(validSql, "CREATE TABLE public.items (id bigint PRIMARY KEY);\n", "utf8");
  await writeFile(invalidCsv, "a,b\n\"broken\"tail,1\n", "utf8");

  let callback: ToolInvocation | undefined;
  registerDatabaseTools({
    tool(name, _description, _schema, toolCallback) {
      if (name === "database") callback = toolCallback;
    },
  }, undefined, { localOnly: true });
  if (!callback) throw new Error("database tool was not registered in localOnly mode");

  const okRes = await callback({
    action: "migration_import",
    import_source: "sql",
    import_file: validSql,
  });
  expect(okRes.isError).toBeUndefined();
  expect(okRes.content[0]?.text).toContain('"applied": false');

  const errRes = await callback({
    action: "migration_import",
    import_source: "csv",
    import_file: invalidCsv,
  });
  expect(errRes.isError).toBe(true);
  expect(errRes.content[0]?.text).toContain('"invalid_csv"');
});
