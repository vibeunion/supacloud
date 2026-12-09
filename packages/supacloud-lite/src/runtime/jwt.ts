/**
 * Minimal HS256 JWT implementation on WebCrypto.
 * Works in Node (>=18) and browsers - no dependencies.
 */

const encoder = new TextEncoder()
const decoder = new TextDecoder()
const PROJECT_API_KEY_ISSUED_AT = 1_641_769_200
const PROJECT_API_KEY_EXPIRES_AT = 4_102_444_800

export interface ProjectApiKeys {
  anonKey: string
  serviceRoleKey: string
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary: string = ''
  const chunk = 0x8000
  for (let i: number = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function base64UrlToBytes(str: string): Uint8Array {
  const base64 = str.replace(/-/g, '+').replace(/_/g, '/')
  const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
  const binary = atob(padded)
  const bytes = new Uint8Array(binary.length)
  for (let i: number = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

async function hmacKey(secret: string, usage: KeyUsage): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    [usage]
  )
}

/** Standard + Supabase/GoTrue claims carried in an access token. Open-ended: any extra claims are preserved. */
export interface JwtClaims {
  [key: string]: unknown
  sub?: string
  role?: string
  exp?: number
  iat?: number
  iss?: string
  aud?: string
  email?: string
  /** authenticator assurance level: 'aal1' (single-factor) or 'aal2' (MFA-verified) */
  aal?: string
  /** authentication methods references, e.g. [{ method: 'password' | 'totp', timestamp }] */
  amr?: { method: string; timestamp: number }[]
}

/** Sign claims as an HS256 JWT. */
export async function signJwt(claims: JwtClaims, secret: string): Promise<string> {
  const header = bytesToBase64Url(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })))
  const payload = bytesToBase64Url(encoder.encode(JSON.stringify(claims)))
  const data = `${header}.${payload}`
  const key = await hmacKey(secret, 'sign')
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(data))
  return `${data}.${bytesToBase64Url(new Uint8Array(sig))}`
}

/** Keep project API keys canonical so CLI output and restarted runtimes remain byte-identical. */
export async function mintProjectApiKeys(jwtSecret: string): Promise<ProjectApiKeys> {
  const commonClaims = {
    iss: 'supabase',
    ref: 'local',
    iat: PROJECT_API_KEY_ISSUED_AT,
    exp: PROJECT_API_KEY_EXPIRES_AT,
  } satisfies JwtClaims
  return {
    anonKey: await signJwt({ ...commonClaims, role: 'anon' }, jwtSecret),
    serviceRoleKey: await signJwt({ ...commonClaims, role: 'service_role' }, jwtSecret),
  }
}

/** Verifies signature and expiry. Returns claims, or null when invalid. */
export async function verifyJwt(token: string, secret: string): Promise<JwtClaims | null> {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [header, payload, signature] = parts
  if (!header || !payload || !signature) return null
  try {
    // Pin the algorithm to HS256 - reject alg:"none" and any alg-swap attempt
    // rather than relying on the HMAC verify to fail.
    const head = JSON.parse(decoder.decode(base64UrlToBytes(header))) as { alg?: string; typ?: string }
    if (head.alg !== 'HS256') return null
    const key = await hmacKey(secret, 'verify')
    const valid = await crypto.subtle.verify(
      'HMAC',
      key,
      base64UrlToBytes(signature) as BufferSource,
      encoder.encode(`${header}.${payload}`)
    )
    if (!valid) return null
    const claims = JSON.parse(decoder.decode(base64UrlToBytes(payload))) as JwtClaims
    if (typeof claims.exp === 'number' && claims.exp * 1000 < Date.now()) return null
    return claims
  } catch {
    return null
  }
}

const SUPPORTED_JWT_ALGS = new Set(['HS256', 'RS256', 'ES256'])

function parseJwksKeys(jwtJwks: string): JsonWebKey[] {
  const parsed = JSON.parse(jwtJwks) as { keys?: unknown } | JsonWebKey
  if (parsed && typeof parsed === 'object' && 'keys' in parsed && Array.isArray(parsed.keys)) {
    return parsed.keys.filter((entry): entry is JsonWebKey => Boolean(entry && typeof entry === 'object'))
  }
  if (parsed && typeof parsed === 'object' && 'kty' in parsed) {
    return [parsed as JsonWebKey]
  }
  return []
}

async function verifyWithJwk(
  alg: 'HS256' | 'RS256' | 'ES256',
  jwk: JsonWebKey,
  signingInput: Uint8Array,
  signatureBytes: Uint8Array,
): Promise<boolean> {
  if (jwk.alg && jwk.alg !== alg) return false
  if (alg === 'RS256') {
    if (jwk.kty !== 'RSA') return false
    const key = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
      false,
      ['verify'],
    )
    return crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signatureBytes as BufferSource, signingInput as BufferSource)
  }
  if (alg === 'ES256') {
    if (jwk.kty !== 'EC' || jwk.crv !== 'P-256') return false
    const key = await crypto.subtle.importKey(
      'jwk',
      jwk,
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['verify'],
    )
    return crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signatureBytes as BufferSource, signingInput as BufferSource)
  }
  if (jwk.kty !== 'oct') return false
  const key = await crypto.subtle.importKey(
    'jwk',
    jwk,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  )
  return crypto.subtle.verify('HMAC', key, signatureBytes as BufferSource, signingInput as BufferSource)
}

/**
 * Verify a JWT against an optional JWKS (RS256/ES256/HS256) and/or symmetric HS256 secret.
 * Rejects `alg: "none"` and unknown algorithms; enforces `exp` claim when present.
 */
export async function verifyJwtWithKeys(
  token: string,
  options: { jwtSecret?: string; jwtJwks?: string },
): Promise<JwtClaims | null> {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const [header, payload, signature] = parts
  if (!header || !payload || !signature) return null
  try {
    const head = JSON.parse(decoder.decode(base64UrlToBytes(header))) as { alg?: string; kid?: string }
    if (!head.alg || head.alg === 'none' || !SUPPORTED_JWT_ALGS.has(head.alg)) return null
    const alg = head.alg as 'HS256' | 'RS256' | 'ES256'
    const signingInput = encoder.encode(`${header}.${payload}`)
    const signatureBytes = base64UrlToBytes(signature)

    let verified = false
    if (options.jwtJwks) {
      const keys = parseJwksKeys(options.jwtJwks)
      const candidates = typeof head.kid === 'string' && head.kid.length > 0
        ? keys.filter((entry) => (entry as JsonWebKey & { kid?: string }).kid === head.kid)
        : keys
      for (const jwk of candidates) {
        try {
          if (await verifyWithJwk(alg, jwk, signingInput, signatureBytes)) {
            verified = true
            break
          }
        } catch {
          // Try next matching candidate JWK.
        }
      }
    }

    if (!verified && alg === 'HS256' && options.jwtSecret) {
      return verifyJwt(token, options.jwtSecret)
    }
    if (!verified) return null

    const claims = JSON.parse(decoder.decode(base64UrlToBytes(payload))) as JwtClaims
    if (typeof claims.exp === 'number' && claims.exp * 1000 < Date.now()) return null
    return claims
  } catch {
    return null
  }
}

/** Decode without verification (for introspection/debugging only). */
export function decodeJwt(token: string): JwtClaims | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  const payload = parts[1]
  if (!payload) return null
  try {
    return JSON.parse(decoder.decode(base64UrlToBytes(payload)))
  } catch {
    return null
  }
}

/** A URL-safe random token (base64url of `bytes` CSPRNG bytes). Used for refresh/one-time/link tokens. */
export function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes)
  crypto.getRandomValues(buf)
  return bytesToBase64Url(buf)
}
