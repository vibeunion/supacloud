import { pbkdf2 as pbkdf2Callback, randomUUID, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { SQL as SQLType } from "bun";
import { SignJWT } from "jose";
import { ApplicationError, type SupAuthRequestContext } from "@supacloud/host";
import { Type } from "typebox";

const pbkdf2Async = promisify(pbkdf2Callback);

export const LoginBody = Type.Object({
  email: Type.String({ minLength: 5, maxLength: 128 }),
  password: Type.String({ minLength: 8, maxLength: 128 }),
});

export const ProfileUpdateBody = Type.Object({
  displayName: Type.String({ minLength: 2, maxLength: 64 }),
});

export const LoginResponse = Type.Object({
  ok: Type.Literal(true),
  userId: Type.String(),
  tenantId: Type.String(),
  role: Type.String(),
  tokenType: Type.Literal("Bearer"),
  accessToken: Type.String(),
});

export const ProfileResponse = Type.Object({
  ok: Type.Literal(true),
  id: Type.String(),
  email: Type.String(),
  displayName: Type.String(),
  tenantId: Type.String(),
  role: Type.String(),
});

export interface AuthServiceConfig {
  readonly sql: SQLType;
  readonly signingKey: CryptoKey | Uint8Array;
  readonly issuer: string;
  readonly audience: string;
  readonly clientId: string;
}

interface DbLoginUserRow {
  readonly id: string;
  readonly email: string;
  readonly password_salt: string;
  readonly password_hash: string;
  readonly tenant_id: string;
  readonly role: string;
  readonly is_active: boolean;
}

interface DbProfileRow {
  readonly id: string;
  readonly email: string;
  readonly display_name: string;
  readonly tenant_id: string;
  readonly role: string;
}

let activeAuthConfig: AuthServiceConfig | undefined;

export function configureSupaCloudAuthService(config: AuthServiceConfig): void {
  activeAuthConfig = config;
}

function requireAuthConfig(): AuthServiceConfig {
  if (!activeAuthConfig) {
    throw new Error("SupaCloud AuthServiceConfig has not been initialized");
  }
  return activeAuthConfig;
}

async function verifyPasswordConstantTime(
  password: string,
  salt: string,
  expectedHex: string,
): Promise<boolean> {
  const expected = Buffer.from(expectedHex, "hex");
  const actual = await pbkdf2Async(password, salt, 1_000, 32, "sha256");
  if (actual.byteLength !== expected.byteLength) return false;
  return timingSafeEqual(actual, expected);
}

export class AuthBenchmarkController {
  async login(body: { email: string; password: string }) {
    const cfg = requireAuthConfig();
    const rows = (await cfg.sql`
      SELECT id, email, password_salt, password_hash, tenant_id, role, is_active
      FROM auth_users
      WHERE email = ${body.email}
      LIMIT 1
    `) as DbLoginUserRow[];
    const user = rows[0];
    if (!user) {
      throw new ApplicationError("Invalid credentials", { status: 401, code: "INVALID_CREDENTIALS" });
    }
    const passwordOk = await verifyPasswordConstantTime(body.password, user.password_salt, user.password_hash);
    if (!passwordOk) {
      throw new ApplicationError("Invalid credentials", { status: 401, code: "INVALID_CREDENTIALS" });
    }
    if (!user.is_active) {
      throw new ApplicationError("Account disabled", { status: 403, code: "ACCOUNT_DISABLED" });
    }

    const sessionId = `sess_login_${randomUUID()}`;
    await cfg.sql`
      INSERT INTO auth_sessions (id, user_id, tenant_id, client_id, expires_at)
      VALUES (${sessionId}, ${user.id}, ${user.tenant_id}, ${cfg.clientId}, NOW() + INTERVAL '1 hour')
    `;

    const nowSec = Math.floor(Date.now() / 1000);
    const accessToken = await new SignJWT({
      client_id: cfg.clientId,
      role: "authenticated",
      sid: sessionId,
    })
      .setProtectedHeader({ alg: "ES256", kid: "bench-es256-k1", typ: "JWT" })
      .setIssuer(cfg.issuer)
      .setAudience(cfg.audience)
      .setSubject(user.id)
      .setIssuedAt(nowSec - 5)
      .setExpirationTime(nowSec + 3600)
      .sign(cfg.signingKey);

    return {
      ok: true as const,
      userId: user.id,
      tenantId: user.tenant_id,
      role: user.role,
      tokenType: "Bearer" as const,
      accessToken,
    };
  }

  async me(ctx: SupAuthRequestContext) {
    const cfg = requireAuthConfig();
    const rows = (await cfg.sql`
      SELECT id, email, display_name, tenant_id, role
      FROM auth_users
      WHERE id = ${ctx.identity.subject} AND is_active = TRUE
      LIMIT 1
    `) as DbProfileRow[];
    const user = rows[0];
    if (!user) {
      throw new ApplicationError("Authenticated user not found", { status: 401, code: "USER_NOT_FOUND" });
    }
    return {
      ok: true as const,
      id: user.id,
      email: user.email,
      displayName: user.display_name,
      tenantId: user.tenant_id,
      role: user.role,
    };
  }

  async updateProfile(body: { displayName: string }, ctx: SupAuthRequestContext) {
    const cfg = requireAuthConfig();
    const rows = (await cfg.sql`
      UPDATE auth_users
      SET display_name = ${body.displayName}, updated_at = NOW()
      WHERE id = ${ctx.identity.subject} AND is_active = TRUE
      RETURNING id, email, display_name, tenant_id, role
    `) as DbProfileRow[];
    const updated = rows[0];
    if (!updated) {
      throw new ApplicationError("Authenticated user not found", { status: 403, code: "USER_INACTIVE" });
    }
    return {
      ok: true as const,
      id: updated.id,
      email: updated.email,
      displayName: updated.display_name,
      tenantId: updated.tenant_id,
      role: updated.role,
    };
  }
}
