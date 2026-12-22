export type AiGatewayLedgerTableName =
  | 'ai_gateway_configs'
  | 'ai_gateway_usage_events'
  | 'ai_gateway_budget_leases'
  | 'ai_gateway_mcp_audit_logs';

export interface AiGatewayLedgerTableMeta {
  readonly name: AiGatewayLedgerTableName;
  readonly ownership: 'project-config' | 'project-coordination' | 'append-only-ledger';
  readonly appendOnly: boolean;
  readonly description: string;
}

export const AI_GATEWAY_LEDGER_TABLES: readonly AiGatewayLedgerTableMeta[] = [
  {
    name: 'ai_gateway_configs',
    ownership: 'project-config',
    appendOnly: false,
    description: 'Per-project AI gateway configuration and published config versions.',
  },
  {
    name: 'ai_gateway_usage_events',
    ownership: 'append-only-ledger',
    appendOnly: true,
    description: 'Append-only AI gateway request usage and cost ledger.',
  },
  {
    name: 'ai_gateway_budget_leases',
    ownership: 'project-coordination',
    appendOnly: false,
    description: 'Per-project budget lease reservations and consumption counters.',
  },
  {
    name: 'ai_gateway_mcp_audit_logs',
    ownership: 'append-only-ledger',
    appendOnly: true,
    description: 'Append-only AI gateway MCP tool invocation audit ledger.',
  },
] as const;

export interface RenderAiGatewayLedgerSqlOptions {
  /** PostgreSQL schema that owns the four ledger tables. Defaults to `public`. */
  readonly schema?: string;
  /** Optional pre-existing runtime role that receives table grants. Never creates roles. */
  readonly runtimeRole?: string;
}

const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const NOTIFY_CHANNEL = 'supacloud_ai_gateway_config_changed';

function assertIdentifier(value: string, label: string): string {
  if (!IDENTIFIER_PATTERN.test(value)) {
    throw new Error(`Invalid ${label} identifier: ${value}`);
  }
  return value;
}

function quoteIdentifier(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

function tenantPredicate(schemaSql: string): string {
  return `project_ref = ${schemaSql}.ai_gateway_current_project_ref()`;
}

/**
 * Render the idempotent LOW-risk migration SQL for the AI gateway ledger.
 *
 * The SQL only creates/updates schema-local objects (functions, tables, indexes,
 * triggers, policies and optional grants). It never emits cluster role DDL.
 */
export function renderAiGatewayLedgerSql(
  options: RenderAiGatewayLedgerSqlOptions = {},
): string {
  const schema = assertIdentifier(options.schema ?? 'public', 'schema');
  const schemaSql = quoteIdentifier(schema);
  const runtimeRole = options.runtimeRole
    ? assertIdentifier(options.runtimeRole, 'runtimeRole')
    : undefined;
  const runtimeRoleSql = runtimeRole ? quoteIdentifier(runtimeRole) : undefined;
  const tenant = tenantPredicate(schemaSql);

  const parts: string[] = [];

  parts.push(`-- SupaCloud AI Gateway ledger (LOW-risk idempotent migration)
-- Schema: ${schemaSql}
-- Four project-scoped tables: ${AI_GATEWAY_LEDGER_TABLES.map((t) => t.name).join(', ')}
-- Runtime grants are optional; this migration never emits cluster role DDL.

CREATE OR REPLACE FUNCTION ${schemaSql}.ai_gateway_current_project_ref()
RETURNS text
LANGUAGE plpgsql
STABLE
AS $$
DECLARE
  claims jsonb;
  project_ref text;
BEGIN
  BEGIN
    claims := NULLIF(current_setting('request.jwt.claims', true), '')::jsonb;
  EXCEPTION WHEN others THEN
    claims := NULL;
  END;
  IF claims IS NOT NULL THEN
    project_ref := NULLIF(claims ->> 'project_ref', '');
    IF project_ref IS NOT NULL THEN
      RETURN project_ref;
    END IF;
  END IF;

  project_ref := NULLIF(current_setting('request.jwt.claim.project_ref', true), '');
  IF project_ref IS NOT NULL THEN
    RETURN project_ref;
  END IF;

  IF to_regprocedure('auth.jwt()') IS NOT NULL THEN
    EXECUTE 'SELECT NULLIF((auth.jwt() ->> ''project_ref''), '''')' INTO project_ref;
  END IF;
  RETURN project_ref;
END;
$$;

CREATE OR REPLACE FUNCTION ${schemaSql}.ai_gateway_reject_append_only_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'append-only table %.% rejects %', TG_TABLE_SCHEMA, TG_TABLE_NAME, TG_OP
    USING ERRCODE = '55000';
END;
$$;

CREATE OR REPLACE FUNCTION ${schemaSql}.ai_gateway_notify_config_changed()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  PERFORM pg_notify('${NOTIFY_CHANNEL}', NEW.project_ref);
  RETURN NEW;
END;
$$;
`);

  parts.push(`CREATE TABLE IF NOT EXISTS ${schemaSql}.ai_gateway_configs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL CHECK (btrim(project_ref) <> ''),
  config_key text NOT NULL DEFAULT 'default' CHECK (btrim(config_key) <> ''),
  enabled boolean NOT NULL DEFAULT true,
  config jsonb NOT NULL DEFAULT '{}'::jsonb,
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  updated_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_gateway_configs_project_key_unique UNIQUE (project_ref, config_key)
);

CREATE INDEX IF NOT EXISTS ai_gateway_configs_project_idx
  ON ${schemaSql}.ai_gateway_configs (project_ref);

CREATE TABLE IF NOT EXISTS ${schemaSql}.ai_gateway_usage_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL CHECK (btrim(project_ref) <> ''),
  request_id text NOT NULL CHECK (btrim(request_id) <> ''),
  provider text NOT NULL,
  model text NOT NULL,
  prompt_tokens bigint NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
  completion_tokens bigint NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
  cost_micros bigint NOT NULL DEFAULT 0 CHECK (cost_micros >= 0),
  status text NOT NULL DEFAULT 'ok',
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_gateway_usage_events_project_created_idx
  ON ${schemaSql}.ai_gateway_usage_events (project_ref, created_at DESC);

CREATE INDEX IF NOT EXISTS ai_gateway_usage_events_project_request_idx
  ON ${schemaSql}.ai_gateway_usage_events (project_ref, request_id);
`);

  parts.push(`CREATE TABLE IF NOT EXISTS ${schemaSql}.ai_gateway_budget_leases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL CHECK (btrim(project_ref) <> ''),
  lease_key text NOT NULL CHECK (btrim(lease_key) <> ''),
  budget_window text NOT NULL DEFAULT 'monthly' CHECK (btrim(budget_window) <> ''),
  limit_micros bigint NOT NULL CHECK (limit_micros >= 0),
  reserved_micros bigint NOT NULL DEFAULT 0 CHECK (reserved_micros >= 0),
  consumed_micros bigint NOT NULL DEFAULT 0 CHECK (consumed_micros >= 0),
  status text NOT NULL DEFAULT 'active',
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_gateway_budget_leases_unique UNIQUE (project_ref, lease_key, budget_window)
);

CREATE INDEX IF NOT EXISTS ai_gateway_budget_leases_project_status_idx
  ON ${schemaSql}.ai_gateway_budget_leases (project_ref, status);

CREATE TABLE IF NOT EXISTS ${schemaSql}.ai_gateway_mcp_audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_ref text NOT NULL CHECK (btrim(project_ref) <> ''),
  request_id text NOT NULL CHECK (btrim(request_id) <> ''),
  tool_name text NOT NULL CHECK (btrim(tool_name) <> ''),
  actor_id text,
  decision text NOT NULL DEFAULT 'allow',
  arguments jsonb NOT NULL DEFAULT '{}'::jsonb,
  result_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ai_gateway_mcp_audit_logs_project_created_idx
  ON ${schemaSql}.ai_gateway_mcp_audit_logs (project_ref, created_at DESC);
`);

  parts.push(`ALTER TABLE ${schemaSql}.ai_gateway_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${schemaSql}.ai_gateway_configs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_gateway_configs_tenant_select ON ${schemaSql}.ai_gateway_configs;
CREATE POLICY ai_gateway_configs_tenant_select
  ON ${schemaSql}.ai_gateway_configs
  FOR SELECT
  TO PUBLIC
  USING (${tenant});

DROP POLICY IF EXISTS ai_gateway_configs_tenant_insert ON ${schemaSql}.ai_gateway_configs;
CREATE POLICY ai_gateway_configs_tenant_insert
  ON ${schemaSql}.ai_gateway_configs
  FOR INSERT
  TO PUBLIC
  WITH CHECK (${tenant});

DROP POLICY IF EXISTS ai_gateway_configs_tenant_update ON ${schemaSql}.ai_gateway_configs;
CREATE POLICY ai_gateway_configs_tenant_update
  ON ${schemaSql}.ai_gateway_configs
  FOR UPDATE
  TO PUBLIC
  USING (${tenant})
  WITH CHECK (${tenant});

DROP POLICY IF EXISTS ai_gateway_configs_tenant_delete ON ${schemaSql}.ai_gateway_configs;
CREATE POLICY ai_gateway_configs_tenant_delete
  ON ${schemaSql}.ai_gateway_configs
  FOR DELETE
  TO PUBLIC
  USING (${tenant});
`);

  parts.push(`ALTER TABLE ${schemaSql}.ai_gateway_usage_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${schemaSql}.ai_gateway_usage_events FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_gateway_usage_events_tenant_select ON ${schemaSql}.ai_gateway_usage_events;
CREATE POLICY ai_gateway_usage_events_tenant_select
  ON ${schemaSql}.ai_gateway_usage_events
  FOR SELECT
  TO PUBLIC
  USING (${tenant});

DROP POLICY IF EXISTS ai_gateway_usage_events_tenant_insert ON ${schemaSql}.ai_gateway_usage_events;
CREATE POLICY ai_gateway_usage_events_tenant_insert
  ON ${schemaSql}.ai_gateway_usage_events
  FOR INSERT
  TO PUBLIC
  WITH CHECK (${tenant});
`);

  parts.push(`ALTER TABLE ${schemaSql}.ai_gateway_budget_leases ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${schemaSql}.ai_gateway_budget_leases FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_gateway_budget_leases_tenant_select ON ${schemaSql}.ai_gateway_budget_leases;
CREATE POLICY ai_gateway_budget_leases_tenant_select
  ON ${schemaSql}.ai_gateway_budget_leases
  FOR SELECT
  TO PUBLIC
  USING (${tenant});

DROP POLICY IF EXISTS ai_gateway_budget_leases_tenant_insert ON ${schemaSql}.ai_gateway_budget_leases;
CREATE POLICY ai_gateway_budget_leases_tenant_insert
  ON ${schemaSql}.ai_gateway_budget_leases
  FOR INSERT
  TO PUBLIC
  WITH CHECK (${tenant});

DROP POLICY IF EXISTS ai_gateway_budget_leases_tenant_update ON ${schemaSql}.ai_gateway_budget_leases;
CREATE POLICY ai_gateway_budget_leases_tenant_update
  ON ${schemaSql}.ai_gateway_budget_leases
  FOR UPDATE
  TO PUBLIC
  USING (${tenant})
  WITH CHECK (${tenant});

DROP POLICY IF EXISTS ai_gateway_budget_leases_tenant_delete ON ${schemaSql}.ai_gateway_budget_leases;
CREATE POLICY ai_gateway_budget_leases_tenant_delete
  ON ${schemaSql}.ai_gateway_budget_leases
  FOR DELETE
  TO PUBLIC
  USING (${tenant});
`);

  parts.push(`ALTER TABLE ${schemaSql}.ai_gateway_mcp_audit_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE ${schemaSql}.ai_gateway_mcp_audit_logs FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_gateway_mcp_audit_logs_tenant_select ON ${schemaSql}.ai_gateway_mcp_audit_logs;
CREATE POLICY ai_gateway_mcp_audit_logs_tenant_select
  ON ${schemaSql}.ai_gateway_mcp_audit_logs
  FOR SELECT
  TO PUBLIC
  USING (${tenant});

DROP POLICY IF EXISTS ai_gateway_mcp_audit_logs_tenant_insert ON ${schemaSql}.ai_gateway_mcp_audit_logs;
CREATE POLICY ai_gateway_mcp_audit_logs_tenant_insert
  ON ${schemaSql}.ai_gateway_mcp_audit_logs
  FOR INSERT
  TO PUBLIC
  WITH CHECK (${tenant});
`);

  parts.push(`-- Append-only enforcement: no UPDATE/DELETE policies exist and mutation triggers reject writes.
DROP TRIGGER IF EXISTS ai_gateway_usage_events_append_only ON ${schemaSql}.ai_gateway_usage_events;
CREATE TRIGGER ai_gateway_usage_events_append_only
  BEFORE UPDATE OR DELETE ON ${schemaSql}.ai_gateway_usage_events
  FOR EACH ROW
  EXECUTE FUNCTION ${schemaSql}.ai_gateway_reject_append_only_mutation();

DROP TRIGGER IF EXISTS ai_gateway_mcp_audit_logs_append_only ON ${schemaSql}.ai_gateway_mcp_audit_logs;
CREATE TRIGGER ai_gateway_mcp_audit_logs_append_only
  BEFORE UPDATE OR DELETE ON ${schemaSql}.ai_gateway_mcp_audit_logs
  FOR EACH ROW
  EXECUTE FUNCTION ${schemaSql}.ai_gateway_reject_append_only_mutation();

-- Config change notification trigger.
DROP TRIGGER IF EXISTS ai_gateway_configs_notify_changed ON ${schemaSql}.ai_gateway_configs;
CREATE TRIGGER ai_gateway_configs_notify_changed
  AFTER INSERT OR UPDATE ON ${schemaSql}.ai_gateway_configs
  FOR EACH ROW
  EXECUTE FUNCTION ${schemaSql}.ai_gateway_notify_config_changed();
`);

  if (runtimeRoleSql) {
    parts.push(`-- Grants for pre-existing runtime role ${runtimeRoleSql}.
GRANT SELECT, INSERT, UPDATE, DELETE ON ${schemaSql}.ai_gateway_configs TO ${runtimeRoleSql};
GRANT SELECT, INSERT, UPDATE, DELETE ON ${schemaSql}.ai_gateway_budget_leases TO ${runtimeRoleSql};
REVOKE UPDATE, DELETE, TRUNCATE ON ${schemaSql}.ai_gateway_usage_events FROM ${runtimeRoleSql};
GRANT SELECT, INSERT ON ${schemaSql}.ai_gateway_usage_events TO ${runtimeRoleSql};
REVOKE UPDATE, DELETE, TRUNCATE ON ${schemaSql}.ai_gateway_mcp_audit_logs FROM ${runtimeRoleSql};
GRANT SELECT, INSERT ON ${schemaSql}.ai_gateway_mcp_audit_logs TO ${runtimeRoleSql};
GRANT EXECUTE ON FUNCTION ${schemaSql}.ai_gateway_current_project_ref() TO ${runtimeRoleSql};
`);
  }

  return parts.join('');
}
