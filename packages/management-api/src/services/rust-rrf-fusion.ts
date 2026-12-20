import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Pointer } from "bun:ffi";

export interface RrfFusionInputHit {
  source_id: string;
  chunk_index: number;
  content: string;
  metadata?: Record<string, unknown>;
  rank: number;
}

export interface RrfFusedResult {
  source_id: string;
  chunk_index: number;
  content: string;
  metadata: Record<string, unknown>;
  rrf_score: number;
  vector_rank: number | null;
  lexical_rank: number | null;
}

export interface RrfFusionInput {
  vectorHits: RrfFusionInputHit[];
  lexicalHits: RrfFusionInputHit[];
  rrfK?: number;
  vectorWeight?: number;
  lexicalWeight?: number;
  limit?: number;
}

type FuseFn = (reqPtr: Pointer | null, reqLen: bigint) => Pointer | null;

interface FfiBindings {
  sc_realtime_core_rrf_fuse: FuseFn;
  sc_realtime_core_buffer_data: (buffer: Pointer) => Pointer;
  sc_realtime_core_buffer_len: (buffer: Pointer) => number | bigint;
  sc_realtime_core_buffer_free: (buffer: Pointer) => void;
}

interface LoadedRrfFfi {
  ffi: FfiBindings;
  ptr: (data: Uint8Array) => Pointer;
  toArrayBuffer: (pointer: Pointer, byteOffset: number, byteLength: number) => ArrayBuffer;
}

function candidateLibraryPaths(): string[] {
  const explicit = process.env["SUPACLOUD_REALTIME_CORE_LIB"]?.trim();
  if (explicit) return [explicit];
  const filenames = [
    "libsupacloud_realtime_core.so",
    "libsupacloud_realtime_core.dylib",
    "supacloud_realtime_core.dll",
  ];
  const execDir = dirname(process.execPath);
  return filenames.map((filename) => join(execDir, filename));
}

async function loadRrfFfi(): Promise<LoadedRrfFfi | null> {
  for (const path of candidateLibraryPaths()) {
    if (path !== process.env["SUPACLOUD_REALTIME_CORE_LIB"]?.trim() && !existsSync(path)) {
      continue;
    }
    try {
      const ffiModule = await import("bun:ffi");
      const { dlopen, FFIType, ptr, toArrayBuffer } = ffiModule;
      const library = dlopen(path, {
        sc_realtime_core_rrf_fuse: {
          args: [FFIType.ptr, FFIType.u64],
          returns: FFIType.ptr,
        },
        sc_realtime_core_buffer_data: {
          args: [FFIType.ptr],
          returns: FFIType.ptr,
        },
        sc_realtime_core_buffer_len: {
          args: [FFIType.ptr],
          returns: FFIType.u64,
        },
        sc_realtime_core_buffer_free: {
          args: [FFIType.ptr],
          returns: FFIType.void,
        },
      });
      return {
        ffi: library.symbols as unknown as FfiBindings,
        ptr,
        toArrayBuffer,
      };
    } catch {
      // Try the next candidate; callers fall back to the TypeScript kernel.
    }
  }
  return null;
}

let loadedFfi: Promise<LoadedRrfFfi | null> | null = null;

function getRrfFfi(): Promise<LoadedRrfFfi | null> {
  loadedFfi ??= loadRrfFfi();
  return loadedFfi;
}

function docKey(hit: Pick<RrfFusionInputHit, "source_id" | "chunk_index">): string {
  return `${hit.source_id}:${hit.chunk_index}`;
}

function readOwnedJson(loaded: LoadedRrfFfi, reply: Pointer | null): unknown {
  if (!reply) return null;
  const data = loaded.ffi.sc_realtime_core_buffer_data(reply);
  const length = Number(loaded.ffi.sc_realtime_core_buffer_len(reply));
  try {
    if (!data || length === 0) return null;
    const bytes = new Uint8Array(loaded.toArrayBuffer(data, 0, length));
    return JSON.parse(new TextDecoder().decode(bytes));
  } finally {
    loaded.ffi.sc_realtime_core_buffer_free(reply);
  }
}

/**
 * Runs weighted RRF fusion through `sc_realtime_core_rrf_fuse` when the
 * realtime-core shared library is available. Returns `null` when the library
 * is missing or rejects the request so callers can use the TypeScript kernel.
 */
export async function fuseHybridRrfWithRust(
  input: RrfFusionInput,
): Promise<RrfFusedResult[] | null> {
  const loaded = await getRrfFfi();
  if (!loaded) return null;

  const byKey = new Map<string, RrfFusionInputHit>();
  for (const hit of input.vectorHits) byKey.set(docKey(hit), hit);
  for (const hit of input.lexicalHits) {
    const key = docKey(hit);
    if (!byKey.has(key)) byKey.set(key, hit);
  }

  const request = {
    lexical_hits: input.lexicalHits.map((hit) => ({
      doc_id: docKey(hit),
      score: 0,
      rank: hit.rank,
    })),
    vector_hits: input.vectorHits.map((hit) => ({
      doc_id: docKey(hit),
      score: 0,
      rank: hit.rank,
    })),
    rrf_k: Math.max(1, input.rrfK ?? 60),
    lexical_weight: input.lexicalWeight ?? 1,
    vector_weight: input.vectorWeight ?? 1,
    limit: input.limit ?? 20,
  };

  let response: unknown;
  try {
    const payload = new TextEncoder().encode(JSON.stringify(request));
    const reply = loaded.ffi.sc_realtime_core_rrf_fuse(loaded.ptr(payload), BigInt(payload.byteLength));
    response = readOwnedJson(loaded, reply);
  } catch {
    return null;
  }
  if (!response || typeof response !== "object") return null;
  const envelope = response as Record<string, unknown>;
  if (envelope["ok"] !== true || !Array.isArray(envelope["hits"])) return null;

  const results: RrfFusedResult[] = [];
  for (const raw of envelope["hits"] as unknown[]) {
    if (!raw || typeof raw !== "object") return null;
    const hit = raw as Record<string, unknown>;
    const docId = hit["doc_id"];
    const rrfScore = hit["rrf_score"];
    const lexicalRank = hit["lexical_rank"];
    const vectorRank = hit["vector_rank"];
    if (
      typeof docId !== "string" ||
      typeof rrfScore !== "number" ||
      !Number.isFinite(rrfScore) ||
      !(lexicalRank === null || Number.isInteger(lexicalRank)) ||
      !(vectorRank === null || Number.isInteger(vectorRank))
    ) {
      return null;
    }
    const source = byKey.get(docId);
    if (!source) return null;
    results.push({
      source_id: source.source_id,
      chunk_index: source.chunk_index,
      content: source.content,
      metadata: source.metadata ?? {},
      rrf_score: rrfScore,
      vector_rank: vectorRank as number | null,
      lexical_rank: lexicalRank as number | null,
    });
  }
  return results;
}
