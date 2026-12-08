import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const initSource = readFileSync(new URL("../../src/db/init.ts", import.meta.url), "utf8");

describe("Studio session schema", () => {
  test("creates an additive hashed-token session table and cleanup indexes", () => {
    expect(initSource).toContain("CREATE TABLE IF NOT EXISTS studio_sessions");
    expect(initSource).toContain("token_hash TEXT UNIQUE NOT NULL");
    expect(initSource).toContain("CREATE INDEX IF NOT EXISTS idx_studio_sessions_expires_at");
    expect(initSource).toContain("CREATE INDEX IF NOT EXISTS idx_studio_sessions_active");

    const tableStart = initSource.indexOf("CREATE TABLE IF NOT EXISTS studio_sessions");
    const tableEnd = initSource.indexOf(");", tableStart);
    const tableSql = initSource.slice(tableStart, tableEnd);
    expect(tableSql).not.toMatch(/\btoken\s+TEXT\b/i);
  });

  test("creates additive hashed cli_sessions and cli_login_codes tables", () => {
    expect(initSource).toContain("CREATE TABLE IF NOT EXISTS cli_sessions");
    expect(initSource).toContain("token_hash TEXT UNIQUE NOT NULL");
    expect(initSource).toContain("CREATE TABLE IF NOT EXISTS cli_login_codes");
    expect(initSource).toContain("code_hash TEXT UNIQUE NOT NULL");

    const cliSessionsStart = initSource.indexOf("CREATE TABLE IF NOT EXISTS cli_sessions");
    const cliSessionsSql = initSource.slice(cliSessionsStart, initSource.indexOf(");", cliSessionsStart));
    expect(cliSessionsSql).not.toMatch(/\btoken\s+TEXT\b/i);

    const cliCodesStart = initSource.indexOf("CREATE TABLE IF NOT EXISTS cli_login_codes");
    const cliCodesSql = initSource.slice(cliCodesStart, initSource.indexOf(");", cliCodesStart));
    expect(cliCodesSql).not.toMatch(/\bcode\s+TEXT\b/i);

    expect(initSource).toContain("CREATE TABLE IF NOT EXISTS cli_device_codes");
    expect(initSource).toContain("device_code_hash TEXT UNIQUE NOT NULL");
    const cliDeviceStart = initSource.indexOf("CREATE TABLE IF NOT EXISTS cli_device_codes");
    const cliDeviceSql = initSource.slice(cliDeviceStart, initSource.indexOf(");", cliDeviceStart));
    expect(cliDeviceSql).not.toMatch(/\bdevice_code\s+TEXT\b/i);
  });
});
