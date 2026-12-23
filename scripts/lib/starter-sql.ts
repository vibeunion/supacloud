import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PGLITE_TEST_BOOTSTRAP_SQL } from "../../packages/testing/src/pglite-harness";
import { PGMQ_CORE_SQL, PGMQ_PUBLIC_SQL, PGMQ_SQL } from "../../packages/testing/src/pgmq-sql";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const SQL_MODULES_DIR = join(REPO_ROOT, "crates/meta-db/sql/sql-modules");

function readCanonicalSqlModule(name: string): string {
  return readFileSync(join(SQL_MODULES_DIR, `${name}.sql`), "utf8");
}

export const BOOTSTRAP_SQL = PGLITE_TEST_BOOTSTRAP_SQL;
export { PGMQ_CORE_SQL, PGMQ_PUBLIC_SQL, PGMQ_SQL };

export const WORKFLOWS_SQL = [
  readCanonicalSqlModule("workflows-public"),
  readCanonicalSqlModule("commands-public"),
  readCanonicalSqlModule("artifacts-public"),
].join("\n\n");
