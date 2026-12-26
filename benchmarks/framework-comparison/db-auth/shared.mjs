import { generateKeyPairSync, pbkdf2 as pbkdf2Callback, pbkdf2Sync, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { SignJWT, importJWK } from "jose";
import pg from "pg";

const pbkdf2Async = promisify(pbkdf2Callback);

export const AUTH_ISSUER = "https://auth.supacloud.internal";
export const AUTH_AUDIENCE = "supacloud-api";
export const AUTH_CLIENT_ID = "supacloud-web";
export const AUTH_PROJECT_ID = "proj_bench_01";
export const AUTH_JWKS_URL = "https://auth.supacloud.internal/.well-known/jwks.json";
export const PBKDF2_ITERATIONS = 1_000;
export const PBKDF2_KEYLEN = 32;
export const DB_POOL_MAX = 32;

export function generateAuthKeyMaterial() {
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "prime256v1",
  });
  const publicJwk = { ...publicKey.export({ format: "jwk" }), kid: "bench-es256-k1", alg: "ES256", use: "sig" };
  const privateJwk = { ...privateKey.export({ format: "jwk" }), kid: "bench-es256-k1", alg: "ES256", use: "sig" };
  const publicPem = publicKey.export({ format: "pem", type: "spki" });
  const privatePem = privateKey.export({ format: "pem", type: "pkcs8" });
  return {
    kid: "bench-es256-k1",
    publicJwk,
    privateJwk,
    publicPem: String(publicPem),
    privatePem: String(privatePem),
  };
}

export function hashPasswordSyncHex(password, salt) {
  return pbkdf2Sync(password, salt, PBKDF2_ITERATIONS, PBKDF2_KEYLEN, "sha256").toString("hex");
}

export async function verifyPasswordAsync(password, salt, expectedHex) {
  const expectedBuf = Buffer.from(expectedHex, "hex");
  const actualBuf = await pbkdf2Async(password, salt, PBKDF2_ITERATIONS, PBKDF2_KEYLEN, "sha256");
  if (actualBuf.byteLength !== expectedBuf.byteLength) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

export async function signBenchAccessToken(privateKey, claims, expiresInSeconds = 3600) {
  const nowSec = Math.floor(Date.now() / 1000);
  return new SignJWT({
    client_id: AUTH_CLIENT_ID,
    role: "authenticated",
    sid: claims.sessionId,
  })
    .setProtectedHeader({ alg: "ES256", kid: "bench-es256-k1", typ: "JWT" })
    .setIssuer(AUTH_ISSUER)
    .setAudience(AUTH_AUDIENCE)
    .setSubject(claims.userId)
    .setIssuedAt(nowSec - 5)
    .setExpirationTime(nowSec + expiresInSeconds)
    .sign(privateKey);
}

export async function seedAuthDatabase(databaseUrl, keyMaterial) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(`
      DROP TABLE IF EXISTS auth_sessions;
      DROP TABLE IF EXISTS auth_users;

      CREATE TABLE auth_users (
        id TEXT PRIMARY KEY,
        email TEXT NOT NULL UNIQUE,
        password_salt TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        display_name TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        role TEXT NOT NULL,
        permissions TEXT[] NOT NULL,
        is_active BOOLEAN NOT NULL DEFAULT TRUE,
        login_count INTEGER NOT NULL DEFAULT 0,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE TABLE auth_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
        tenant_id TEXT NOT NULL,
        client_id TEXT NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );

      CREATE INDEX idx_auth_sessions_active
        ON auth_sessions (id, user_id)
        WHERE revoked_at IS NULL;
    `);

    for (let idx = 1; idx <= 64; idx += 1) {
      const suffix = String(idx).padStart(3, "0");
      const userId = `user_${suffix}`;
      const sessionId = `sess_${suffix}`;
      const email = `user${suffix}@example.com`;
      const password = `SupaCloud#2026!User${suffix}`;
      const salt = `salt_bench_${suffix}_v1`;
      const hash = hashPasswordSyncHex(password, salt);
      const displayName = `User ${suffix}`;
      await client.query(
        `INSERT INTO auth_users (id, email, password_salt, password_hash, display_name, tenant_id, role, permissions, is_active)
         VALUES ($1, $2, $3, $4, $5, 'tenant_alpha', 'member', ARRAY['profile:read', 'profile:write'], TRUE)`,
        [userId, email, salt, hash, displayName],
      );
      await client.query(
        `INSERT INTO auth_sessions (id, user_id, tenant_id, client_id, expires_at)
         VALUES ($1, $2, 'tenant_alpha', $3, NOW() + INTERVAL '2 hours')`,
        [sessionId, userId, AUTH_CLIENT_ID],
      );
    }

    // Negative security fixtures: read-only user, disabled user, and revoked DB session
    const roSalt = "salt_readonly_v1";
    await client.query(
      `INSERT INTO auth_users (id, email, password_salt, password_hash, display_name, tenant_id, role, permissions, is_active)
       VALUES ('user_readonly', 'readonly@example.com', $1, $2, 'Readonly User', 'tenant_alpha', 'viewer', ARRAY['profile:read'], TRUE)`,
      [roSalt, hashPasswordSyncHex("Readonly#2026!Pass", roSalt)],
    );
    await client.query(
      `INSERT INTO auth_sessions (id, user_id, tenant_id, client_id, expires_at)
       VALUES ('sess_readonly', 'user_readonly', 'tenant_alpha', $1, NOW() + INTERVAL '2 hours')`,
      [AUTH_CLIENT_ID],
    );

    const disSalt = "salt_disabled_v1";
    await client.query(
      `INSERT INTO auth_users (id, email, password_salt, password_hash, display_name, tenant_id, role, permissions, is_active)
       VALUES ('user_disabled', 'disabled@example.com', $1, $2, 'Disabled User', 'tenant_alpha', 'member', ARRAY['profile:read'], FALSE)`,
      [disSalt, hashPasswordSyncHex("Disabled#2026!Pass", disSalt)],
    );

    const revSalt = "salt_revoked_v1";
    await client.query(
      `INSERT INTO auth_users (id, email, password_salt, password_hash, display_name, tenant_id, role, permissions, is_active)
       VALUES ('user_revoked', 'revoked@example.com', $1, $2, 'Revoked User', 'tenant_alpha', 'member', ARRAY['profile:read', 'profile:write'], TRUE)`,
      [revSalt, hashPasswordSyncHex("Revoked#2026!Pass", revSalt)],
    );
    await client.query(
      `INSERT INTO auth_sessions (id, user_id, tenant_id, client_id, expires_at, revoked_at)
       VALUES ('sess_revoked', 'user_revoked', 'tenant_alpha', $1, NOW() + INTERVAL '2 hours', NOW() - INTERVAL '1 minute')`,
      [AUTH_CLIENT_ID],
    );

    await client.query("ANALYZE auth_users; ANALYZE auth_sessions;");
  } finally {
    await client.end();
  }

  const privateKey = await importJWK(keyMaterial.privateJwk, "ES256");
  const activeToken = await signBenchAccessToken(privateKey, { userId: "user_001", sessionId: "sess_001" }, 3600);
  const profileToken = await signBenchAccessToken(privateKey, { userId: "user_003", sessionId: "sess_003" }, 3600);
  const readonlyToken = await signBenchAccessToken(privateKey, { userId: "user_readonly", sessionId: "sess_readonly" }, 3600);
  const revokedSessionToken = await signBenchAccessToken(privateKey, { userId: "user_revoked", sessionId: "sess_revoked" }, 3600);
  const expiredToken = await signBenchAccessToken(privateKey, { userId: "user_001", sessionId: "sess_001" }, -600);
  const parts = activeToken.split(".");
  const sigChars = parts[2].split("");
  sigChars[4] = sigChars[4] === "A" ? "B" : "A";
  const tamperedToken = `${parts[0]}.${parts[1]}.${sigChars.join("")}`;

  return {
    activeToken,
    profileToken,
    readonlyToken,
    revokedSessionToken,
    expiredToken,
    tamperedToken,
    loginCredentials: {
      email: "user002@example.com",
      password: "SupaCloud#2026!User002",
    },
  };
}

export async function resetTransientAuthRows(databaseUrl) {
  const client = new pg.Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query("DELETE FROM auth_sessions WHERE id LIKE 'sess_login_%'");
    await client.query("UPDATE auth_users SET display_name = 'User 003', login_count = 0 WHERE id IN ('user_002', 'user_003')");
  } finally {
    await client.end();
  }
}
