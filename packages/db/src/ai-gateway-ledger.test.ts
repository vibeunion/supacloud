import { describe, expect, test } from 'bun:test';
import {
  AI_GATEWAY_LEDGER_TABLES,
  renderAiGatewayLedgerSql,
} from './ai-gateway-ledger';

const EXPECTED_TABLES = [
  'ai_gateway_configs',
  'ai_gateway_usage_events',
  'ai_gateway_budget_leases',
  'ai_gateway_mcp_audit_logs',
] as const;

describe('AI_GATEWAY_LEDGER_TABLES', () => {
  test('exposes metadata and ownership for exactly four tables', () => {
    expect(AI_GATEWAY_LEDGER_TABLES.map((table) => table.name)).toEqual([
      ...EXPECTED_TABLES,
    ]);

    for (const table of AI_GATEWAY_LEDGER_TABLES) {
      expect(table.ownership).toBeTruthy();
      expect(table.description.length).toBeGreaterThan(0);
    }
  });

  test('marks usage events and MCP audit logs as append-only', () => {
    const appendOnly = AI_GATEWAY_LEDGER_TABLES.filter(
      (table) => table.appendOnly,
    ).map((table) => table.name);
    expect(appendOnly.sort()).toEqual([
      'ai_gateway_mcp_audit_logs',
      'ai_gateway_usage_events',
    ]);
  });
});

describe('renderAiGatewayLedgerSql', () => {
  const sql = renderAiGatewayLedgerSql();

  test('creates all four tables idempotently', () => {
    for (const table of EXPECTED_TABLES) {
      expect(sql).toContain(`CREATE TABLE IF NOT EXISTS "public".${table}`);
    }
  });

  test('enables and forces row level security on every table', () => {
    for (const table of EXPECTED_TABLES) {
      expect(sql).toContain(
        `ALTER TABLE "public".${table} ENABLE ROW LEVEL SECURITY;`,
      );
      expect(sql).toContain(
        `ALTER TABLE "public".${table} FORCE ROW LEVEL SECURITY;`,
      );
    }
    expect(sql.match(/FORCE ROW LEVEL SECURITY/g)?.length).toBe(4);
  });

  test('defines tenant isolation policies from JWT claims', () => {
    expect(sql).toContain('request.jwt.claims');
    expect(sql).toContain('auth.jwt()');
    expect(sql).toContain('ai_gateway_current_project_ref()');
    expect(sql).toContain('project_ref = "public".ai_gateway_current_project_ref()');
  });

  test('attaches config change pg_notify trigger', () => {
    expect(sql).toContain(
      "PERFORM pg_notify('supacloud_ai_gateway_config_changed', NEW.project_ref);",
    );
    expect(sql).toContain(
      'CREATE TRIGGER ai_gateway_configs_notify_changed',
    );
    expect(sql).toContain(
      'EXECUTE FUNCTION "public".ai_gateway_notify_config_changed();',
    );
    expect(sql).toMatch(/AFTER INSERT OR UPDATE ON "public"\.ai_gateway_configs/);
  });

  test('never emits cluster role DDL', () => {
    expect(sql).not.toMatch(/\bCREATE\s+ROLE\b/i);
    expect(sql).not.toMatch(/\bALTER\s+ROLE\b/i);
    expect(sql).not.toMatch(/\bDROP\s+ROLE\b/i);
    expect(sql).not.toMatch(/\bBYPASSRLS\b/i);
  });

  test('enforces append-only tables with triggers and no UPDATE/DELETE policies', () => {
    for (const table of [
      'ai_gateway_usage_events',
      'ai_gateway_mcp_audit_logs',
    ]) {
      expect(sql).toContain(`CREATE TRIGGER ${table}_append_only`);
      expect(sql).toContain(
        `BEFORE UPDATE OR DELETE ON "public".${table}`,
      );
      expect(sql).not.toContain(`POLICY ${table}_tenant_update`);
      expect(sql).not.toContain(`POLICY ${table}_tenant_delete`);
    }
    expect(sql).toContain('ai_gateway_reject_append_only_mutation');
  });

  test('supports custom schema and optional runtime role grants without role DDL', () => {
    const custom = renderAiGatewayLedgerSql({
      schema: 'tenant_ledger',
      runtimeRole: 'app_runtime',
    });
    for (const table of EXPECTED_TABLES) {
      expect(custom).toContain(`CREATE TABLE IF NOT EXISTS "tenant_ledger".${table}`);
      expect(custom).toContain(
        `ALTER TABLE "tenant_ledger".${table} FORCE ROW LEVEL SECURITY;`,
      );
    }
    expect(custom).toContain(
      'GRANT SELECT, INSERT ON "tenant_ledger".ai_gateway_usage_events TO "app_runtime";',
    );
    expect(custom).toContain(
      'GRANT SELECT, INSERT ON "tenant_ledger".ai_gateway_mcp_audit_logs TO "app_runtime";',
    );
    expect(custom).not.toMatch(/\bCREATE\s+ROLE\b/i);
    expect(custom).not.toMatch(/\bALTER\s+ROLE\b/i);
  });

  test('rejects invalid identifiers', () => {
    expect(() => renderAiGatewayLedgerSql({ schema: 'bad;drop' })).toThrow();
    expect(() =>
      renderAiGatewayLedgerSql({ runtimeRole: 'bad role' }),
    ).toThrow();
  });
});
