import { expect, test, afterEach } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planGenericImport } from "./generic-import";

const temporary: string[] = [];
afterEach(async () => {
  for (const directory of temporary.splice(0)) {
    await rm(directory, { recursive: true, force: true });
  }
});

async function planMysql(sql: string) {
  const directory = await mkdtemp(join(tmpdir(), "migration-import-issue-cap-"));
  temporary.push(directory);
  const importFile = join(directory, "schema.sql");
  await writeFile(importFile, sql, "utf8");
  return planGenericImport({ source: "mysql", importFile });
}

function warningTables(count: number) {
  return Array.from(
    { length: count },
    (_, index) => `CREATE TABLE table_${index} (id INT) ENGINE=InnoDB;`,
  ).join("\n");
}

const invalidTable = "CREATE TABLE broken (id INT, id INT);";

test("blocks SQL generation when the first error arrives after 200 warnings", async () => {
  const plan = await planMysql(`${warningTables(200)}\n${invalidTable}`);
  expect(plan.errors.map((issue) => issue.code)).toContain("duplicate_column");
  expect(plan.files).toEqual([]);
  expect(plan.report.issues.map((issue) => issue.code)).toContain("issues_truncated");
  expect(plan.report.issues.length).toBeLessThanOrEqual(201);
});

test("retains a first fatal error even after earlier warnings already truncated", async () => {
  const plan = await planMysql(`${warningTables(400)}\n${invalidTable}`);
  expect(plan.errors.map((issue) => issue.code)).toContain("duplicate_column");
  expect(plan.files).toEqual([]);
  expect(plan.report.issues.length).toBeLessThanOrEqual(201);
});

test("warning-only plans remain writable and diagnostic counts stay bounded", async () => {
  const plan = await planMysql(warningTables(400));
  expect(plan.errors).toEqual([]);
  expect(plan.files).toHaveLength(1);
  expect(plan.report.issues.map((issue) => issue.code)).toContain("issues_truncated");
  expect(plan.report.issues.length).toBeLessThanOrEqual(201);
});

test("ordinary invalid input still blocks SQL generation", async () => {
  const plan = await planMysql(invalidTable);
  expect(plan.errors.map((issue) => issue.code)).toContain("duplicate_column");
  expect(plan.files).toEqual([]);
});
