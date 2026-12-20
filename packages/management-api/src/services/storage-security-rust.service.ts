import { config } from "../config";

export type StorageSecurityRiskLevel = "safe" | "warning" | "blocked";

export interface StorageMediaInspectionReport {
  detected_mime: string | null;
  risk: StorageSecurityRiskLevel;
  reasons: string[];
}

export interface StorageSecurityRustOptions {
  baseUrl: string;
  internalToken: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}

export interface StorageSigV4Verification {
  valid: boolean;
  access_key_id?: string;
  region?: string;
  service?: string;
  date?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export class StorageSecurityRustError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "StorageSecurityRustError";
  }
}

export class StorageSecurityRustService {
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: StorageSecurityRustOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  isConfigured(): boolean {
    return (
      this.options.baseUrl.length > 0 &&
      new TextEncoder().encode(this.options.internalToken).byteLength >= 32
    );
  }

  async validateKey(input: { bucket?: string; objectKey?: string }): Promise<boolean> {
    await this.request("/internal/v1/storage/security/validate-key", {
      ...(input.bucket === undefined ? {} : { bucket: input.bucket }),
      ...(input.objectKey === undefined ? {} : { object_key: input.objectKey }),
    });
    return true;
  }

  async verifySigV4(input: {
    authorization: string;
    secretKey: string;
    stringToSign: string;
  }): Promise<StorageSigV4Verification> {
    const { status, payload } = await this.requestRaw("/internal/v1/storage/security/sigv4/verify", {
      authorization: input.authorization,
      secret_key: input.secretKey,
      string_to_sign: input.stringToSign,
    });
    if (status !== 200 && status !== 403) {
      const code =
        typeof payload["error"] === "string" ? payload["error"] : `HTTP_${status}`;
      throw new StorageSecurityRustError(status, code, code);
    }
    return {
      valid: status === 200 && payload["valid"] === true,
      ...(typeof payload["access_key_id"] === "string"
        ? { access_key_id: payload["access_key_id"] }
        : {}),
      ...(typeof payload["region"] === "string" ? { region: payload["region"] } : {}),
      ...(typeof payload["service"] === "string" ? { service: payload["service"] } : {}),
      ...(typeof payload["date"] === "string" ? { date: payload["date"] } : {}),
    };
  }

  async multipartEtag(
    parts: ReadonlyArray<{ partNumber: number; etag: string; sizeBytes: number }>,
  ): Promise<string> {
    const payload = await this.request("/internal/v1/storage/security/multipart/etag", {
      parts: parts.map((part) => ({
        part_number: part.partNumber,
        etag: part.etag,
        size_bytes: part.sizeBytes,
      })),
    });
    if (typeof payload["etag"] !== "string") {
      throw new StorageSecurityRustError(502, "INVALID_RESPONSE", "missing composite etag");
    }
    return payload["etag"];
  }

  async inspectMedia(
    declaredMime: string,
    sampleBytes: Uint8Array,
  ): Promise<StorageMediaInspectionReport> {
    const payload = await this.request("/internal/v1/storage/security/media/inspect", {
      declared_mime: declaredMime,
      sample_base64: Buffer.from(sampleBytes).toString("base64"),
    });
    const detected = payload["detected_mime"];
    const risk = payload["risk"];
    const reasons = payload["reasons"];
    if (
      !(detected === null || typeof detected === "string") ||
      (risk !== "safe" && risk !== "warning" && risk !== "blocked") ||
      !Array.isArray(reasons) ||
      reasons.some((reason) => typeof reason !== "string")
    ) {
      throw new StorageSecurityRustError(502, "INVALID_RESPONSE", "malformed media inspection");
    }
    return {
      detected_mime: detected,
      risk,
      reasons: reasons.slice(),
    };
  }

  private async request(
    pathname: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const { status, payload: parsed } = await this.requestRaw(pathname, payload);
    if (status < 200 || status >= 300) {
      const code =
        typeof parsed["error"] === "string" ? parsed["error"] : `HTTP_${status}`;
      throw new StorageSecurityRustError(status, code, code);
    }
    return parsed;
  }

  private async requestRaw(
    pathname: string,
    payload: Record<string, unknown>,
  ): Promise<{ status: number; payload: Record<string, unknown> }> {
    if (!this.isConfigured()) {
      throw new StorageSecurityRustError(503, "NOT_CONFIGURED", "storage security bridge is not configured");
    }
    const timeoutMs =
      Number.isSafeInteger(this.options.timeoutMs) && this.options.timeoutMs > 0
        ? this.options.timeoutMs
        : 2_000;
    let response: Response;
    try {
      response = await this.fetchImpl(new URL(pathname, this.options.baseUrl), {
        method: "POST",
        headers: {
          accept: "application/json",
          "content-type": "application/json",
          "x-supacloud-internal-auth": this.options.internalToken,
        },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new StorageSecurityRustError(
        503,
        "UNAVAILABLE",
        error instanceof Error ? error.message : String(error),
      );
    }
    const parsed: unknown = await response.json().catch(() => ({}));
    if (!isRecord(parsed)) {
      throw new StorageSecurityRustError(502, "INVALID_RESPONSE", "expected JSON object");
    }
    return { status: response.status, payload: parsed };
  }
}

export const storageSecurityRustService = new StorageSecurityRustService({
  baseUrl: config.pgredisRuntimeInternalUrl,
  internalToken: config.pgredisRuntimeInternalToken,
  timeoutMs: config.pgredisRuntimeInternalTimeoutMs,
});
