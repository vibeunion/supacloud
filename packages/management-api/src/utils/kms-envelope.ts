import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { safeOutboundFetch } from "./outbound-http";

export const KMS_ENVELOPE_PREFIX = "enc:v2:";

export type KmsProviderKind = "local" | "external-http";

export type KmsEnvelopeContext = {
  projectRef?: string | null;
  scope?: string | null;
  name?: string | null;
  purpose?: string | null;
};

export type KmsWrapResult = {
  keyId: string;
  keyVersion: number;
  provider: KmsProviderKind;
  wrappedDek: string;
};

export type KmsEnvelopeHeader = {
  v: 2;
  alg: "aes-256-gcm";
  kid: string;
  ver: number;
  provider: KmsProviderKind;
  edek: string;
  aad?: string;
};

export interface KmsKeyProvider {
  readonly provider: KmsProviderKind;
  readonly activeKeyId: string;
  readonly activeKeyVersion: number;
  wrapKey(dek: Buffer, context?: KmsEnvelopeContext): Promise<KmsWrapResult>;
  unwrapKey(
    wrappedDek: string,
    keyId: string,
    keyVersion: number,
    context?: KmsEnvelopeContext,
  ): Promise<Buffer>;
  rewrapKey?(
    wrappedDek: string,
    keyId: string,
    keyVersion: number,
    context?: KmsEnvelopeContext,
  ): Promise<KmsWrapResult>;
}

export class KmsEnvelopeError extends Error {
  constructor(
    message: string,
    readonly code = "kms_error",
    readonly statusCode = 500,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "KmsEnvelopeError";
  }
}

export function canonicalEnvelopeAad(context?: KmsEnvelopeContext): string | undefined {
  if (!context) return undefined;
  const normalized: Record<string, string> = {};
  if (context.projectRef) normalized["projectRef"] = context.projectRef;
  if (context.scope) normalized["scope"] = context.scope;
  if (context.name) normalized["name"] = context.name;
  if (context.purpose) normalized["purpose"] = context.purpose;
  const keys = Object.keys(normalized).sort();
  if (keys.length === 0) return undefined;
  return JSON.stringify(Object.fromEntries(keys.map((key) => [key, normalized[key]])));
}

export function deriveKek(masterMaterial: string, keyId: string, keyVersion: number): Buffer {
  if (masterMaterial.length < 32) {
    throw new KmsEnvelopeError(
      "KMS master key material must contain at least 32 characters",
      "kms_invalid_key",
      500,
    );
  }
  const salt = createHash("sha256").update(`supacloud:kms:salt:${keyId}`).digest();
  const derived = hkdfSync(
    "sha256",
    Buffer.from(masterMaterial, "utf8"),
    salt,
    Buffer.from(`supacloud:kms:kek:v2:${keyId}:${keyVersion}`, "utf8"),
    32,
  );
  return Buffer.from(derived);
}

export function kmsKeyFingerprint(masterMaterial: string, keyId: string, keyVersion: number): string {
  const kek = deriveKek(masterMaterial, keyId, keyVersion);
  return createHash("sha256")
    .update(`supacloud:kms:fp:v2:${keyId}:${keyVersion}:`, "utf8")
    .update(kek)
    .digest("hex");
}

function wrapDekSync(dek: Buffer, kek: Buffer, aad?: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", kek, iv);
  if (aad) cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(dek), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]).toString("base64url");
}

function unwrapDekSync(wrappedDek: string, kek: Buffer, aad?: string): Buffer {
  const raw = Buffer.from(wrappedDek, "base64url");
  if (raw.length < 29) {
    throw new KmsEnvelopeError("Invalid wrapped DEK payload", "kms_invalid_wrapped_dek", 400);
  }
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ciphertext = raw.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", kek, iv);
  if (aad) decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

export type LocalKeyRingEntry = {
  keyId: string;
  keyVersion: number;
  material: string;
};

export class LocalKmsKeyProvider implements KmsKeyProvider {
  readonly provider = "local" as const;
  readonly activeKeyId: string;
  readonly activeKeyVersion: number;
  private readonly keyRing = new Map<string, string>();

  constructor(options: {
    activeKeyId: string;
    activeKeyVersion: number;
    activeMaterial: string;
    historicalKeys?: LocalKeyRingEntry[];
  }) {
    this.activeKeyId = options.activeKeyId;
    this.activeKeyVersion = options.activeKeyVersion;
    this.registerKey(options.activeKeyId, options.activeKeyVersion, options.activeMaterial);
    for (const entry of options.historicalKeys ?? []) {
      if (entry.material) {
        this.registerKey(entry.keyId, entry.keyVersion, entry.material);
      }
    }
  }

  registerKey(keyId: string, keyVersion: number, material: string): void {
    if (material.length < 32) {
      throw new KmsEnvelopeError(
        "KMS key material must contain at least 32 characters",
        "kms_invalid_key",
        500,
      );
    }
    this.keyRing.set(`${keyId}:${keyVersion}`, material);
  }

  private resolveMaterial(keyId: string, keyVersion: number): string {
    const exact = this.keyRing.get(`${keyId}:${keyVersion}`);
    if (exact) return exact;
    throw new KmsEnvelopeError(
      `KMS key ${keyId} version ${keyVersion} is not available in keyring`,
      "kms_key_not_found",
      404,
    );
  }

  wrapKeySync(dek: Buffer, context?: KmsEnvelopeContext): KmsWrapResult {
    const material = this.resolveMaterial(this.activeKeyId, this.activeKeyVersion);
    const kek = deriveKek(material, this.activeKeyId, this.activeKeyVersion);
    const aad = canonicalEnvelopeAad(context);
    return {
      keyId: this.activeKeyId,
      keyVersion: this.activeKeyVersion,
      provider: this.provider,
      wrappedDek: wrapDekSync(dek, kek, aad),
    };
  }

  unwrapKeySync(
    wrappedDek: string,
    keyId: string,
    keyVersion: number,
    context?: KmsEnvelopeContext,
  ): Buffer {
    const material = this.resolveMaterial(keyId, keyVersion);
    const kek = deriveKek(material, keyId, keyVersion);
    const aad = canonicalEnvelopeAad(context);
    try {
      return unwrapDekSync(wrappedDek, kek, aad);
    } catch (error: unknown) {
      if (error instanceof KmsEnvelopeError) throw error;
      throw new KmsEnvelopeError(
        "Failed to unwrap DEK with local KMS key",
        "kms_unwrap_failed",
        400,
        { cause: error },
      );
    }
  }

  async wrapKey(dek: Buffer, context?: KmsEnvelopeContext): Promise<KmsWrapResult> {
    return this.wrapKeySync(dek, context);
  }

  async unwrapKey(
    wrappedDek: string,
    keyId: string,
    keyVersion: number,
    context?: KmsEnvelopeContext,
  ): Promise<Buffer> {
    return this.unwrapKeySync(wrappedDek, keyId, keyVersion, context);
  }

  async rewrapKey(
    wrappedDek: string,
    keyId: string,
    keyVersion: number,
    context?: KmsEnvelopeContext,
  ): Promise<KmsWrapResult> {
    const dek = this.unwrapKeySync(wrappedDek, keyId, keyVersion, context);
    return this.wrapKeySync(dek, context);
  }
}

export type HttpExternalKmsFetch = (url: string, init: RequestInit) => Promise<Response>;

export class HttpExternalKmsProvider implements KmsKeyProvider {
  readonly provider = "external-http" as const;
  readonly activeKeyId: string;
  readonly activeKeyVersion: number;
  private readonly endpoint: string;
  private readonly token?: string | undefined;
  private readonly timeoutMs: number;
  private readonly allowPrivateEndpoint: boolean;
  private readonly fetchImpl?: HttpExternalKmsFetch | undefined;

  constructor(options: {
    endpoint: string;
    activeKeyId: string;
    activeKeyVersion: number;
    token?: string | undefined;
    timeoutMs?: number | undefined;
    allowPrivateEndpoint?: boolean | undefined;
    fetchImpl?: HttpExternalKmsFetch | undefined;
  }) {
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.activeKeyId = options.activeKeyId;
    this.activeKeyVersion = options.activeKeyVersion;
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.allowPrivateEndpoint = options.allowPrivateEndpoint ?? false;
    this.fetchImpl = options.fetchImpl;
  }

  private async postJson<T extends Record<string, unknown>>(
    path: string,
    body: Record<string, unknown>,
  ): Promise<T> {
    const url = `${this.endpoint}${path}`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.token) {
      headers["Authorization"] = `Bearer ${this.token}`;
    }
    const init: RequestInit = {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    const response = this.fetchImpl
      ? await this.fetchImpl(url, init)
      : this.allowPrivateEndpoint
        ? await globalThis.fetch(url, init)
        : await safeOutboundFetch(url, init, { maxResponseBytes: 64 * 1024 });

    if (!response.ok) {
      throw new KmsEnvelopeError(
        `External KMS ${path} failed with status ${response.status}`,
        "kms_external_http_error",
        502,
      );
    }
    return await response.json() as T;
  }

  async wrapKey(dek: Buffer, context?: KmsEnvelopeContext): Promise<KmsWrapResult> {
    const result = await this.postJson<{
      wrapped_dek?: string;
      key_id?: string;
      key_version?: number;
    }>("/wrap", {
      key_id: this.activeKeyId,
      key_version: this.activeKeyVersion,
      plaintext_dek: dek.toString("base64url"),
      context: context ?? {},
    });
    if (typeof result.wrapped_dek !== "string" || result.wrapped_dek.length === 0) {
      throw new KmsEnvelopeError("External KMS wrap response missing wrapped_dek", "kms_invalid_response", 502);
    }
    return {
      keyId: typeof result.key_id === "string" ? result.key_id : this.activeKeyId,
      keyVersion: typeof result.key_version === "number" ? result.key_version : this.activeKeyVersion,
      provider: this.provider,
      wrappedDek: result.wrapped_dek,
    };
  }

  async unwrapKey(
    wrappedDek: string,
    keyId: string,
    keyVersion: number,
    context?: KmsEnvelopeContext,
  ): Promise<Buffer> {
    const result = await this.postJson<{ plaintext_dek?: string }>("/unwrap", {
      key_id: keyId,
      key_version: keyVersion,
      wrapped_dek: wrappedDek,
      context: context ?? {},
    });
    if (typeof result.plaintext_dek !== "string" || result.plaintext_dek.length === 0) {
      throw new KmsEnvelopeError("External KMS unwrap response missing plaintext_dek", "kms_invalid_response", 502);
    }
    const dek = Buffer.from(result.plaintext_dek, "base64url");
    if (dek.length !== 32) {
      throw new KmsEnvelopeError("External KMS returned invalid DEK length", "kms_invalid_response", 502);
    }
    return dek;
  }
}

export function isEnvelopeSecret(value: string | null | undefined): boolean {
  return typeof value === "string" && value.startsWith(KMS_ENVELOPE_PREFIX);
}

export function parseEnvelopeSecret(value: string): {
  header: KmsEnvelopeHeader;
  payload: Buffer;
} {
  if (!isEnvelopeSecret(value)) {
    throw new KmsEnvelopeError("Value is not a KMS envelope secret", "kms_invalid_envelope", 400);
  }
  const rest = value.slice(KMS_ENVELOPE_PREFIX.length);
  const dot = rest.indexOf(".");
  if (dot <= 0) {
    throw new KmsEnvelopeError("Malformed KMS envelope structure", "kms_invalid_envelope", 400);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(rest.slice(0, dot), "base64url").toString("utf8"));
  } catch (error: unknown) {
    throw new KmsEnvelopeError("Malformed KMS envelope header", "kms_invalid_envelope", 400, { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new KmsEnvelopeError("Invalid KMS envelope header", "kms_invalid_envelope", 400);
  }
  const header = parsed as Partial<KmsEnvelopeHeader>;
  if (
    header.v !== 2
    || header.alg !== "aes-256-gcm"
    || typeof header.kid !== "string"
    || typeof header.ver !== "number"
    || (header.provider !== "local" && header.provider !== "external-http")
    || typeof header.edek !== "string"
  ) {
    throw new KmsEnvelopeError("Incomplete KMS envelope header", "kms_invalid_envelope", 400);
  }
  const payload = Buffer.from(rest.slice(dot + 1), "base64url");
  if (payload.length < 28) {
    throw new KmsEnvelopeError("Invalid KMS envelope payload", "kms_invalid_envelope", 400);
  }
  return {
    header: header as KmsEnvelopeHeader,
    payload,
  };
}

function encodeEnvelope(header: KmsEnvelopeHeader, payload: Buffer): string {
  const encodedHeader = Buffer.from(JSON.stringify(header), "utf8").toString("base64url");
  return `${KMS_ENVELOPE_PREFIX}${encodedHeader}.${payload.toString("base64url")}`;
}

function sealWithDek(plaintext: string, dek: Buffer, aad?: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", dek, iv);
  if (aad) cipher.setAAD(Buffer.from(aad, "utf8"));
  const ciphertext = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ciphertext]);
}

function openWithDek(payload: Buffer, dek: Buffer, aad?: string): string {
  const iv = payload.subarray(0, 12);
  const tag = payload.subarray(12, 28);
  const ciphertext = payload.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", dek, iv);
  if (aad) decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

export async function encryptEnvelope(
  plaintext: string,
  provider: KmsKeyProvider,
  context?: KmsEnvelopeContext,
): Promise<{ ciphertext: string; header: KmsEnvelopeHeader }> {
  const dek = randomBytes(32);
  const aad = canonicalEnvelopeAad(context);
  const wrapped = await provider.wrapKey(dek, context);
  const payload = sealWithDek(plaintext, dek, aad);
  const header: KmsEnvelopeHeader = {
    v: 2,
    alg: "aes-256-gcm",
    kid: wrapped.keyId,
    ver: wrapped.keyVersion,
    provider: wrapped.provider,
    edek: wrapped.wrappedDek,
    ...(aad ? { aad } : {}),
  };
  return { ciphertext: encodeEnvelope(header, payload), header };
}

export async function decryptEnvelope(
  ciphertext: string,
  provider: KmsKeyProvider,
  expectedContext?: KmsEnvelopeContext,
): Promise<{ plaintext: string; header: KmsEnvelopeHeader }> {
  const { header, payload } = parseEnvelopeSecret(ciphertext);
  const expectedAad = canonicalEnvelopeAad(expectedContext);
  if (expectedAad && header.aad && header.aad !== expectedAad) {
    throw new KmsEnvelopeError(
      "KMS envelope context mismatch",
      "kms_context_mismatch",
      403,
    );
  }
  const effectiveAad = expectedAad ?? header.aad;
  const effectiveContext = expectedContext ?? (header.aad ? (JSON.parse(header.aad) as KmsEnvelopeContext) : undefined);
  const dek = await provider.unwrapKey(header.edek, header.kid, header.ver, effectiveContext);
  try {
    const plaintext = openWithDek(payload, dek, effectiveAad);
    return { plaintext, header };
  } catch (error: unknown) {
    throw new KmsEnvelopeError(
      "Failed to decrypt KMS envelope payload",
      "kms_decrypt_failed",
      400,
      { cause: error },
    );
  }
}

export async function rewrapEnvelope(
  ciphertext: string,
  sourceProvider: KmsKeyProvider,
  targetProvider: KmsKeyProvider,
  context?: KmsEnvelopeContext,
): Promise<{ ciphertext: string; header: KmsEnvelopeHeader }> {
  const { header, payload } = parseEnvelopeSecret(ciphertext);
  const expectedAad = canonicalEnvelopeAad(context);
  if (expectedAad && header.aad && header.aad !== expectedAad) {
    throw new KmsEnvelopeError(
      "KMS envelope context mismatch during rewrap",
      "kms_context_mismatch",
      403,
    );
  }
  const effectiveContext = context ?? (header.aad ? (JSON.parse(header.aad) as KmsEnvelopeContext) : undefined);
  let wrapped: KmsWrapResult;
  if (sourceProvider === targetProvider && targetProvider.rewrapKey) {
    wrapped = await targetProvider.rewrapKey(header.edek, header.kid, header.ver, effectiveContext);
  } else {
    const dek = await sourceProvider.unwrapKey(header.edek, header.kid, header.ver, effectiveContext);
    wrapped = await targetProvider.wrapKey(dek, effectiveContext);
  }
  const nextHeader: KmsEnvelopeHeader = {
    ...header,
    kid: wrapped.keyId,
    ver: wrapped.keyVersion,
    provider: wrapped.provider,
    edek: wrapped.wrappedDek,
  };
  return {
    ciphertext: encodeEnvelope(nextHeader, payload),
    header: nextHeader,
  };
}

export function encryptEnvelopeSync(
  plaintext: string,
  provider: LocalKmsKeyProvider,
  context?: KmsEnvelopeContext,
): string {
  const dek = randomBytes(32);
  const aad = canonicalEnvelopeAad(context);
  const wrapped = provider.wrapKeySync(dek, context);
  const payload = sealWithDek(plaintext, dek, aad);
  const header: KmsEnvelopeHeader = {
    v: 2,
    alg: "aes-256-gcm",
    kid: wrapped.keyId,
    ver: wrapped.keyVersion,
    provider: wrapped.provider,
    edek: wrapped.wrappedDek,
    ...(aad ? { aad } : {}),
  };
  return encodeEnvelope(header, payload);
}

export function decryptEnvelopeSync(
  ciphertext: string,
  provider: LocalKmsKeyProvider,
  expectedContext?: KmsEnvelopeContext,
): string {
  const { header, payload } = parseEnvelopeSecret(ciphertext);
  const expectedAad = canonicalEnvelopeAad(expectedContext);
  if (expectedAad && header.aad && header.aad !== expectedAad) {
    throw new KmsEnvelopeError("KMS envelope context mismatch", "kms_context_mismatch", 403);
  }
  const effectiveAad = expectedAad ?? header.aad;
  const effectiveContext = expectedContext ?? (header.aad ? (JSON.parse(header.aad) as KmsEnvelopeContext) : undefined);
  const dek = provider.unwrapKeySync(header.edek, header.kid, header.ver, effectiveContext);
  return openWithDek(payload, dek, effectiveAad);
}
