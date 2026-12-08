import { sql } from "../db";

export type CliSessionScope = "admin" | "project";
export type CliDeviceCodeStatus = "pending" | "approved" | "denied" | "consumed";

export interface CliSessionRecord {
  id: string;
  username: string;
  scope: CliSessionScope;
  projectRef: string | null;
  label: string;
  expiresAt: Date;
  createdAt?: Date;
  lastSeenAt?: Date;
  revokedAt?: Date | null;
}

export interface CliSessionListItem {
  id: string;
  username: string;
  scope: CliSessionScope;
  projectRef: string | null;
  label: string;
  createdAt: Date;
  lastSeenAt: Date;
  expiresAt: Date;
  revokedAt: Date | null;
  active: boolean;
}

export interface CliSessionSlidingRenewal {
  renewIfBefore: Date;
  newExpiresAt: Date;
}

export interface CliLoginCodeRecord {
  id: string;
  username: string;
  scope: CliSessionScope;
  projectRef: string | null;
  label: string;
  codeChallenge: string;
  redirectUri: string;
  expiresAt: Date;
}

export interface CliDeviceCodeRecord {
  id: string;
  userCode: string;
  status: CliDeviceCodeStatus;
  username: string | null;
  scope: CliSessionScope | null;
  projectRef: string | null;
  label: string;
  expiresAt: Date;
}

export interface CreateCliLoginCodeInput {
  codeHash: string;
  username: string;
  scope: CliSessionScope;
  projectRef: string | null;
  label: string;
  codeChallenge: string;
  redirectUri: string;
  expiresAt: Date;
}

export interface CreateCliSessionInput {
  username: string;
  scope: CliSessionScope;
  projectRef: string | null;
  label: string;
  tokenHash: string;
  expiresAt: Date;
  ipHash: string;
  userAgent: string;
}

export interface CreateCliDeviceCodeInput {
  deviceCodeHash: string;
  userCode: string;
  label: string;
  projectRef: string | null;
  expiresAt: Date;
}

export interface DecideCliDeviceCodeInput {
  userCode: string;
  decision: "approve" | "deny";
  username: string;
  scope: CliSessionScope | null;
  projectRef: string | null;
}

export interface CliSessionRepository {
  createLoginCode(input: CreateCliLoginCodeInput): Promise<CliLoginCodeRecord>;
  consumeLoginCode(codeHash: string): Promise<CliLoginCodeRecord | null>;
  createSession(input: CreateCliSessionInput): Promise<CliSessionRecord>;
  findActiveByTokenHash(tokenHash: string, renewal?: CliSessionSlidingRenewal): Promise<CliSessionRecord | null>;
  revokeByTokenHash(tokenHash: string): Promise<boolean>;
  listSessions(limit?: number): Promise<CliSessionListItem[]>;
  revokeById(id: string): Promise<boolean>;
  createDeviceCode(input: CreateCliDeviceCodeInput): Promise<CliDeviceCodeRecord>;
  findDeviceCodeByHash(deviceCodeHash: string): Promise<CliDeviceCodeRecord | null>;
  decideDeviceCode(input: DecideCliDeviceCodeInput): Promise<CliDeviceCodeRecord | null>;
  consumeApprovedDeviceCode(deviceCodeHash: string): Promise<CliDeviceCodeRecord | null>;
  consumeDeniedDeviceCode(deviceCodeHash: string): Promise<boolean>;
}

type CliSessionRow = {
  id: string;
  username: string;
  scope: CliSessionScope;
  project_ref: string | null;
  label: string;
  expires_at: Date | string;
  created_at?: Date | string;
  last_seen_at?: Date | string;
  revoked_at?: Date | string | null;
};

type CliLoginCodeRow = {
  id: string;
  username: string;
  scope: CliSessionScope;
  project_ref: string | null;
  label: string;
  code_challenge: string;
  redirect_uri: string;
  expires_at: Date | string;
};

type CliDeviceCodeRow = {
  id: string;
  user_code: string;
  status: CliDeviceCodeStatus;
  username: string | null;
  scope: CliSessionScope | null;
  project_ref: string | null;
  label: string;
  expires_at: Date | string;
};

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function mapCliSession(row: CliSessionRow): CliSessionRecord {
  return {
    id: row.id,
    username: row.username,
    scope: row.scope,
    projectRef: row.project_ref,
    label: row.label,
    expiresAt: toDate(row.expires_at),
    ...(row.created_at !== undefined ? { createdAt: toDate(row.created_at) } : {}),
    ...(row.last_seen_at !== undefined ? { lastSeenAt: toDate(row.last_seen_at) } : {}),
    ...(row.revoked_at !== undefined
      ? { revokedAt: row.revoked_at === null ? null : toDate(row.revoked_at) }
      : {}),
  };
}

function mapCliSessionListItem(row: CliSessionRow): CliSessionListItem {
  const expiresAt = toDate(row.expires_at);
  const revokedAt = row.revoked_at ? toDate(row.revoked_at) : null;
  return {
    id: row.id,
    username: row.username,
    scope: row.scope,
    projectRef: row.project_ref,
    label: row.label,
    createdAt: row.created_at ? toDate(row.created_at) : expiresAt,
    lastSeenAt: row.last_seen_at ? toDate(row.last_seen_at) : expiresAt,
    expiresAt,
    revokedAt,
    active: revokedAt === null && expiresAt.getTime() > Date.now(),
  };
}

function mapCliLoginCode(row: CliLoginCodeRow): CliLoginCodeRecord {
  return {
    id: row.id,
    username: row.username,
    scope: row.scope,
    projectRef: row.project_ref,
    label: row.label,
    codeChallenge: row.code_challenge,
    redirectUri: row.redirect_uri,
    expiresAt: toDate(row.expires_at),
  };
}

function mapCliDeviceCode(row: CliDeviceCodeRow): CliDeviceCodeRecord {
  return {
    id: row.id,
    userCode: row.user_code,
    status: row.status,
    username: row.username,
    scope: row.scope,
    projectRef: row.project_ref,
    label: row.label,
    expiresAt: toDate(row.expires_at),
  };
}

async function createLoginCode(input: CreateCliLoginCodeInput): Promise<CliLoginCodeRecord> {
  await sql`
    DELETE FROM cli_login_codes
    WHERE expires_at <= NOW() OR consumed_at IS NOT NULL
  `;
  const [row] = await sql`
    INSERT INTO cli_login_codes (
      code_hash, username, scope, project_ref, label, code_challenge, redirect_uri, expires_at
    )
    VALUES (
      ${input.codeHash}, ${input.username}, ${input.scope}, ${input.projectRef},
      ${input.label}, ${input.codeChallenge}, ${input.redirectUri}, ${input.expiresAt}
    )
    RETURNING id, username, scope, project_ref, label, code_challenge, redirect_uri, expires_at
  ` as unknown as CliLoginCodeRow[];
  if (!row) throw new Error("Failed to create CLI login code");
  return mapCliLoginCode(row);
}

async function consumeLoginCode(codeHash: string): Promise<CliLoginCodeRecord | null> {
  const [row] = await sql`
    UPDATE cli_login_codes
    SET consumed_at = NOW()
    WHERE code_hash = ${codeHash}
      AND consumed_at IS NULL
      AND expires_at > NOW()
    RETURNING id, username, scope, project_ref, label, code_challenge, redirect_uri, expires_at
  ` as unknown as CliLoginCodeRow[];
  return row ? mapCliLoginCode(row) : null;
}

async function createSession(input: CreateCliSessionInput): Promise<CliSessionRecord> {
  await sql`
    DELETE FROM cli_sessions
    WHERE expires_at <= NOW()
  `;
  const [row] = await sql`
    INSERT INTO cli_sessions (
      username, scope, project_ref, label, token_hash, expires_at, ip_hash, user_agent
    )
    VALUES (
      ${input.username}, ${input.scope}, ${input.projectRef}, ${input.label},
      ${input.tokenHash}, ${input.expiresAt}, ${input.ipHash}, ${input.userAgent}
    )
    RETURNING id, username, scope, project_ref, label, expires_at, created_at, last_seen_at, revoked_at
  ` as unknown as CliSessionRow[];
  if (!row) throw new Error("Failed to create CLI session");
  return mapCliSession(row);
}

async function findActiveByTokenHash(
  tokenHash: string,
  renewal?: CliSessionSlidingRenewal,
): Promise<CliSessionRecord | null> {
  const [row] = renewal
    ? await sql`
        UPDATE cli_sessions
        SET last_seen_at = NOW(),
            expires_at = CASE
              WHEN expires_at <= ${renewal.renewIfBefore} THEN ${renewal.newExpiresAt}
              ELSE expires_at
            END
        WHERE token_hash = ${tokenHash}
          AND revoked_at IS NULL
          AND expires_at > NOW()
        RETURNING id, username, scope, project_ref, label, expires_at, created_at, last_seen_at, revoked_at
      ` as unknown as CliSessionRow[]
    : await sql`
        UPDATE cli_sessions
        SET last_seen_at = NOW()
        WHERE token_hash = ${tokenHash}
          AND revoked_at IS NULL
          AND expires_at > NOW()
        RETURNING id, username, scope, project_ref, label, expires_at, created_at, last_seen_at, revoked_at
      ` as unknown as CliSessionRow[];
  return row ? mapCliSession(row) : null;
}

async function revokeByTokenHash(tokenHash: string): Promise<boolean> {
  const rows = await sql`
    UPDATE cli_sessions
    SET revoked_at = NOW(), last_seen_at = NOW()
    WHERE token_hash = ${tokenHash} AND revoked_at IS NULL
    RETURNING id
  `;
  return rows.length > 0;
}

async function listSessions(limit = 100): Promise<CliSessionListItem[]> {
  const capped = Math.max(1, Math.min(limit, 200));
  const rows = await sql`
    SELECT id, username, scope, project_ref, label, created_at, last_seen_at, expires_at, revoked_at
    FROM cli_sessions
    ORDER BY created_at DESC
    LIMIT ${capped}
  ` as unknown as CliSessionRow[];
  return rows.map(mapCliSessionListItem);
}

async function revokeById(id: string): Promise<boolean> {
  const rows = await sql`
    UPDATE cli_sessions
    SET revoked_at = NOW(), last_seen_at = NOW()
    WHERE id = ${id} AND revoked_at IS NULL
    RETURNING id
  `;
  return rows.length > 0;
}

async function createDeviceCode(input: CreateCliDeviceCodeInput): Promise<CliDeviceCodeRecord> {
  await sql`
    DELETE FROM cli_device_codes
    WHERE expires_at <= NOW() OR consumed_at IS NOT NULL
  `;
  const [row] = await sql`
    INSERT INTO cli_device_codes (
      device_code_hash, user_code, label, project_ref, expires_at
    )
    VALUES (
      ${input.deviceCodeHash}, ${input.userCode}, ${input.label}, ${input.projectRef}, ${input.expiresAt}
    )
    RETURNING id, user_code, status, username, scope, project_ref, label, expires_at
  ` as unknown as CliDeviceCodeRow[];
  if (!row) throw new Error("Failed to create CLI device code");
  return mapCliDeviceCode(row);
}

async function findDeviceCodeByHash(deviceCodeHash: string): Promise<CliDeviceCodeRecord | null> {
  const [row] = await sql`
    SELECT id, user_code, status, username, scope, project_ref, label, expires_at
    FROM cli_device_codes
    WHERE device_code_hash = ${deviceCodeHash}
    LIMIT 1
  ` as unknown as CliDeviceCodeRow[];
  return row ? mapCliDeviceCode(row) : null;
}

async function decideDeviceCode(input: DecideCliDeviceCodeInput): Promise<CliDeviceCodeRecord | null> {
  const nextStatus = input.decision === "approve" ? "approved" : "denied";
  const [row] = await sql`
    UPDATE cli_device_codes
    SET status = ${nextStatus},
        username = ${input.username},
        scope = ${input.decision === "approve" ? input.scope : null},
        project_ref = ${input.decision === "approve" ? input.projectRef : null},
        approved_at = NOW()
    WHERE user_code = ${input.userCode}
      AND status = 'pending'
      AND expires_at > NOW()
    RETURNING id, user_code, status, username, scope, project_ref, label, expires_at
  ` as unknown as CliDeviceCodeRow[];
  return row ? mapCliDeviceCode(row) : null;
}

async function consumeApprovedDeviceCode(deviceCodeHash: string): Promise<CliDeviceCodeRecord | null> {
  const [row] = await sql`
    UPDATE cli_device_codes
    SET status = 'consumed', consumed_at = NOW()
    WHERE device_code_hash = ${deviceCodeHash}
      AND status = 'approved'
      AND consumed_at IS NULL
      AND expires_at > NOW()
    RETURNING id, user_code, status, username, scope, project_ref, label, expires_at
  ` as unknown as CliDeviceCodeRow[];
  return row ? mapCliDeviceCode(row) : null;
}

async function consumeDeniedDeviceCode(deviceCodeHash: string): Promise<boolean> {
  const rows = await sql`
    UPDATE cli_device_codes
    SET status = 'consumed', consumed_at = NOW()
    WHERE device_code_hash = ${deviceCodeHash}
      AND status = 'denied'
      AND consumed_at IS NULL
    RETURNING id
  `;
  return rows.length > 0;
}

export const cliSessionRepository: CliSessionRepository = {
  createLoginCode,
  consumeLoginCode,
  createSession,
  findActiveByTokenHash,
  revokeByTokenHash,
  listSessions,
  revokeById,
  createDeviceCode,
  findDeviceCodeByHash,
  decideDeviceCode,
  consumeApprovedDeviceCode,
  consumeDeniedDeviceCode,
};
