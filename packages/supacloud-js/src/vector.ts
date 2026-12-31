/**
 * Zero-dependency helpers for Postrust/PostgreSQL `pgvector` wire serialization and parsing.
 *
 * Postrust accepts JSON numeric arrays or pgvector text literals (`"[0.1,0.2]"`) on writes/RPCs
 * and returns PostgreSQL's text literal form on `SELECT`.
 */
export type PgVectorInput = readonly number[] | Float32Array | Float64Array | string;

const PG_VECTOR_TOKEN_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function assertExpectedDimensions(length: number, expectedDimensions?: number): void {
  if (expectedDimensions === undefined) return;
  if (!Number.isSafeInteger(expectedDimensions) || expectedDimensions < 1) {
    throw new RangeError(`Expected vector dimension must be a positive integer, got ${expectedDimensions}`);
  }
  if (length !== expectedDimensions) {
    throw new RangeError(`Expected embedding length ${expectedDimensions}, got ${length}`);
  }
}

function assertNonEmptyFiniteValues(values: readonly number[] | Float32Array | Float64Array): void {
  if (values.length === 0) {
    throw new RangeError("Embedding vector must contain at least 1 dimension");
  }
  for (let i = 0; i < values.length; i += 1) {
    const value = values[i];
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new TypeError(`Embedding vector contains non-finite number at index ${i}`);
    }
  }
}

/**
 * Formats a numeric vector array or typed array into a canonical `pgvector` literal (`"[0.1,0.2]"`).
 */
export function formatPgVector(
  input: readonly number[] | Float32Array | Float64Array,
  expectedDimensions?: number,
): string {
  assertNonEmptyFiniteValues(input);
  assertExpectedDimensions(input.length, expectedDimensions);
  const parts: string[] = new Array(input.length);
  for (let i = 0; i < input.length; i += 1) {
    parts[i] = String(input[i]);
  }
  return `[${parts.join(",")}]`;
}

/**
 * Parses a Postrust/PostgreSQL `pgvector` wire value (`"[0.1,0.2]"`, `number[]`, or typed array)
 * into a validated finite `number[]`.
 */
export function parsePgVector(raw: PgVectorInput): number[] {
  if (typeof raw !== "string") {
    assertNonEmptyFiniteValues(raw);
    const out: number[] = new Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) {
      out[i] = raw[i]!;
    }
    return out;
  }

  const trimmed = raw.trim();
  if (!trimmed.startsWith("[") || !trimmed.endsWith("]")) {
    throw new SyntaxError("Invalid pgvector literal: expected bracketed '[...]' format");
  }
  const inner = trimmed.slice(1, -1).trim();
  if (inner.length === 0) {
    throw new RangeError("Embedding vector must contain at least 1 dimension");
  }

  const tokens = inner.split(",");
  const out: number[] = new Array(tokens.length);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!.trim();
    if (!PG_VECTOR_TOKEN_RE.test(token)) {
      throw new SyntaxError(`Invalid pgvector element at index ${i}: ${JSON.stringify(token)}`);
    }
    const parsed = Number(token);
    if (!Number.isFinite(parsed)) {
      throw new TypeError(`Embedding vector contains non-finite number at index ${i}`);
    }
    out[i] = parsed;
  }
  return out;
}

/**
 * Normalizes any supported `PgVectorInput` into a validated `number[]` for JSON RPC/insert payloads.
 */
export function toPgVectorArray(input: PgVectorInput, expectedDimensions?: number): number[] {
  const values = parsePgVector(input);
  assertExpectedDimensions(values.length, expectedDimensions);
  return values;
}

/**
 * Parses a Postrust/PostgreSQL `pgvector` wire value into a `Float32Array`, verifying finiteness
 * after float32 narrowing and optional expected dimensionality.
 */
export function parsePgVectorFloat32(
  raw: PgVectorInput,
  expectedDimensions?: number,
): Float32Array {
  const values = parsePgVector(raw);
  assertExpectedDimensions(values.length, expectedDimensions);
  const out = new Float32Array(values.length);
  for (let i = 0; i < values.length; i += 1) {
    const v = values[i]!;
    out[i] = v;
    if (!Number.isFinite(out[i])) {
      throw new TypeError(`Embedding vector overflows Float32Array at index ${i}`);
    }
  }
  return out;
}
