import { createHash } from "node:crypto";

export interface CachedTransformEntry {
    bytes: Uint8Array;
    contentType: string;
    etag: string;
    vary?: string;
    pdfPageCount?: string;
    videoDuration?: string;
    videoWidth?: string;
    videoHeight?: string;
    imageEngine: string;
    expiresAt: number;
}

export interface CachedPdfMetaEntry {
    pages: number;
    etag: string;
    imageEngine: string;
    expiresAt: number;
}

export interface CachedVideoMetaEntry {
    meta: Record<string, unknown>;
    etag: string;
    imageEngine: string;
    expiresAt: number;
}

export interface CachedImageInfoEntry {
    info: Record<string, unknown>;
    etag: string;
    imageEngine: string;
    expiresAt: number;
}

const DEFAULT_CACHE_MAX_BYTES = 128 * 1024 * 1024;
const DEFAULT_CACHE_MAX_ENTRIES = 512;
const DEFAULT_CACHE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_SINGLE_ENTRY_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_META_ENTRIES = 2048;

function resolveNonNegativeInt(raw: string | undefined, fallback: number): number {
    if (raw === undefined || raw.trim() === "") return fallback;
    const parsed = Number(raw);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : fallback;
}

export interface TransformResultCacheOptions {
    maxBytes?: number;
    maxEntries?: number;
    ttlMs?: number;
    maxSingleEntryBytes?: number;
    maxMetaEntries?: number;
}

export class TransformResultCache {
    private readonly entries = new Map<string, CachedTransformEntry>();
    private readonly pdfMetaEntries = new Map<string, CachedPdfMetaEntry>();
    private readonly videoMetaEntries = new Map<string, CachedVideoMetaEntry>();
    private readonly imageInfoEntries = new Map<string, CachedImageInfoEntry>();
    private readonly inflight = new Map<string, Promise<unknown>>();
    private totalBytes = 0;

    private readonly maxBytesOverride?: number;
    private readonly maxEntriesOverride?: number;
    private readonly ttlMsOverride?: number;
    private readonly maxSingleEntryBytesOverride?: number;
    private readonly maxMetaEntriesOverride?: number;

    constructor(options: TransformResultCacheOptions = {}) {
        this.maxBytesOverride = options.maxBytes;
        this.maxEntriesOverride = options.maxEntries;
        this.ttlMsOverride = options.ttlMs;
        this.maxSingleEntryBytesOverride = options.maxSingleEntryBytes;
        this.maxMetaEntriesOverride = options.maxMetaEntries;
    }

    private get maxBytes(): number {
        return this.maxBytesOverride
            ?? resolveNonNegativeInt(process.env.SUPACLOUD_TRANSFORM_CACHE_MAX_BYTES, DEFAULT_CACHE_MAX_BYTES);
    }

    private get maxEntries(): number {
        return this.maxEntriesOverride
            ?? resolveNonNegativeInt(process.env.SUPACLOUD_TRANSFORM_CACHE_MAX_ENTRIES, DEFAULT_CACHE_MAX_ENTRIES);
    }

    private get ttlMs(): number {
        return this.ttlMsOverride
            ?? resolveNonNegativeInt(process.env.SUPACLOUD_TRANSFORM_CACHE_TTL_MS, DEFAULT_CACHE_TTL_MS);
    }

    private get maxSingleEntryBytes(): number {
        return this.maxSingleEntryBytesOverride ?? DEFAULT_MAX_SINGLE_ENTRY_BYTES;
    }

    private get maxMetaEntries(): number {
        return this.maxMetaEntriesOverride ?? DEFAULT_MAX_META_ENTRIES;
    }

    buildKey(parts: readonly string[]): string {
        const hash = createHash("sha256");
        for (const part of parts) {
            hash.update(part);
            hash.update("\0");
        }
        return hash.digest("hex");
    }

    get(key: string, now = Date.now()): CachedTransformEntry | null {
        if (this.maxBytes === 0 || this.maxEntries === 0 || this.ttlMs === 0) return null;
        const entry = this.entries.get(key);
        if (!entry) return null;
        if (entry.expiresAt <= now) {
            this.entries.delete(key);
            this.totalBytes = Math.max(0, this.totalBytes - entry.bytes.byteLength);
            return null;
        }
        // Refresh LRU order
        this.entries.delete(key);
        this.entries.set(key, entry);
        return entry;
    }

    set(
        key: string,
        entry: Omit<CachedTransformEntry, "expiresAt">,
        now = Date.now(),
    ): void {
        const maxBytes = this.maxBytes;
        const maxEntries = this.maxEntries;
        const ttlMs = this.ttlMs;
        if (maxBytes === 0 || maxEntries === 0 || ttlMs === 0) return;

        const size = entry.bytes.byteLength;
        if (size > this.maxSingleEntryBytes || size > maxBytes) return;

        const existing = this.entries.get(key);
        if (existing) {
            this.entries.delete(key);
            this.totalBytes = Math.max(0, this.totalBytes - existing.bytes.byteLength);
        }

        while (
            (this.totalBytes + size > maxBytes || this.entries.size >= maxEntries)
            && this.entries.size > 0
        ) {
            const oldestKey = this.entries.keys().next().value;
            if (oldestKey === undefined) break;
            const oldest = this.entries.get(oldestKey);
            this.entries.delete(oldestKey);
            if (oldest) {
                this.totalBytes = Math.max(0, this.totalBytes - oldest.bytes.byteLength);
            }
        }

        this.entries.set(key, {
            ...entry,
            expiresAt: now + ttlMs,
        });
        this.totalBytes += size;
    }

    getPdfMeta(key: string, now = Date.now()): CachedPdfMetaEntry | null {
        if (this.maxBytes === 0 || this.ttlMs === 0) return null;
        const entry = this.pdfMetaEntries.get(key);
        if (!entry) return null;
        if (entry.expiresAt <= now) {
            this.pdfMetaEntries.delete(key);
            return null;
        }
        this.pdfMetaEntries.delete(key);
        this.pdfMetaEntries.set(key, entry);
        return entry;
    }

    setPdfMeta(
        key: string,
        entry: Omit<CachedPdfMetaEntry, "expiresAt">,
        now = Date.now(),
    ): void {
        const ttlMs = this.ttlMs;
        if (this.maxBytes === 0 || ttlMs === 0) return;

        if (this.pdfMetaEntries.has(key)) {
            this.pdfMetaEntries.delete(key);
        }
        while (this.pdfMetaEntries.size >= this.maxMetaEntries && this.pdfMetaEntries.size > 0) {
            const oldestKey = this.pdfMetaEntries.keys().next().value;
            if (oldestKey === undefined) break;
            this.pdfMetaEntries.delete(oldestKey);
        }
        this.pdfMetaEntries.set(key, {
            ...entry,
            expiresAt: now + ttlMs,
        });
    }

    getVideoMeta(key: string, now = Date.now()): CachedVideoMetaEntry | null {
        if (this.maxBytes === 0 || this.ttlMs === 0) return null;
        const entry = this.videoMetaEntries.get(key);
        if (!entry) return null;
        if (entry.expiresAt <= now) {
            this.videoMetaEntries.delete(key);
            return null;
        }
        this.videoMetaEntries.delete(key);
        this.videoMetaEntries.set(key, entry);
        return entry;
    }

    setVideoMeta(
        key: string,
        entry: Omit<CachedVideoMetaEntry, "expiresAt">,
        now = Date.now(),
    ): void {
        const ttlMs = this.ttlMs;
        if (this.maxBytes === 0 || ttlMs === 0) return;

        if (this.videoMetaEntries.has(key)) {
            this.videoMetaEntries.delete(key);
        }
        while (this.videoMetaEntries.size >= this.maxMetaEntries && this.videoMetaEntries.size > 0) {
            const oldestKey = this.videoMetaEntries.keys().next().value;
            if (oldestKey === undefined) break;
            this.videoMetaEntries.delete(oldestKey);
        }
        this.videoMetaEntries.set(key, {
            ...entry,
            expiresAt: now + ttlMs,
        });
    }

    getImageInfo(key: string, now = Date.now()): CachedImageInfoEntry | null {
        if (this.maxBytes === 0 || this.ttlMs === 0) return null;
        const entry = this.imageInfoEntries.get(key);
        if (!entry) return null;
        if (entry.expiresAt <= now) {
            this.imageInfoEntries.delete(key);
            return null;
        }
        this.imageInfoEntries.delete(key);
        this.imageInfoEntries.set(key, entry);
        return entry;
    }

    setImageInfo(
        key: string,
        entry: Omit<CachedImageInfoEntry, "expiresAt">,
        now = Date.now(),
    ): void {
        const ttlMs = this.ttlMs;
        if (this.maxBytes === 0 || ttlMs === 0) return;

        if (this.imageInfoEntries.has(key)) {
            this.imageInfoEntries.delete(key);
        }
        while (this.imageInfoEntries.size >= this.maxMetaEntries && this.imageInfoEntries.size > 0) {
            const oldestKey = this.imageInfoEntries.keys().next().value;
            if (oldestKey === undefined) break;
            this.imageInfoEntries.delete(oldestKey);
        }
        this.imageInfoEntries.set(key, {
            ...entry,
            expiresAt: now + ttlMs,
        });
    }

    coalesce<T>(key: string, loader: () => Promise<T>): Promise<T> {
        const existing = this.inflight.get(key);
        if (existing) {
            return existing as Promise<T>;
        }
        const promise = loader().finally(() => {
            if (this.inflight.get(key) === promise) {
                this.inflight.delete(key);
            }
        });
        this.inflight.set(key, promise);
        return promise;
    }

    clear(): void {
        this.entries.clear();
        this.pdfMetaEntries.clear();
        this.videoMetaEntries.clear();
        this.imageInfoEntries.clear();
        this.inflight.clear();
        this.totalBytes = 0;
    }

    stats(): { entries: number; bytes: number; metaEntries: number; imageInfoEntries: number; inflight: number } {
        return {
            entries: this.entries.size,
            bytes: this.totalBytes,
            metaEntries: this.pdfMetaEntries.size + this.videoMetaEntries.size,
            imageInfoEntries: this.imageInfoEntries.size,
            inflight: this.inflight.size,
        };
    }
}

export const transformResultCache = new TransformResultCache();

export type MediaTransformKind = "image" | "pdf" | "video";
export type MediaTransformOutcome = "hit" | "l2_hit" | "miss" | "304" | "error";

const MEDIA_DURATION_BUCKETS_MS = [10, 50, 100, 250, 500, 1000, 5000] as const;

interface MediaTransformMetricBucket {
    requests: number;
    errors: number;
    durationSumMs: number;
    buckets: number[];
    outcomes: Record<MediaTransformOutcome, number>;
    statuses: Map<number, number>;
}

const mediaMetricState: Record<MediaTransformKind, MediaTransformMetricBucket> = {
    image: {
        requests: 0,
        errors: 0,
        durationSumMs: 0,
        buckets: MEDIA_DURATION_BUCKETS_MS.map(() => 0),
        outcomes: { hit: 0, l2_hit: 0, miss: 0, "304": 0, error: 0 },
        statuses: new Map(),
    },
    pdf: {
        requests: 0,
        errors: 0,
        durationSumMs: 0,
        buckets: MEDIA_DURATION_BUCKETS_MS.map(() => 0),
        outcomes: { hit: 0, l2_hit: 0, miss: 0, "304": 0, error: 0 },
        statuses: new Map(),
    },
    video: {
        requests: 0,
        errors: 0,
        durationSumMs: 0,
        buckets: MEDIA_DURATION_BUCKETS_MS.map(() => 0),
        outcomes: { hit: 0, l2_hit: 0, miss: 0, "304": 0, error: 0 },
        statuses: new Map(),
    },
};

export function recordMediaTransformMetric(input: {
    kind: MediaTransformKind;
    outcome: MediaTransformOutcome;
    status: number;
    durationMs: number;
}): void {
    const state = mediaMetricState[input.kind];
    state.requests += 1;
    state.outcomes[input.outcome] += 1;
    if (input.status >= 400 || input.outcome === "error") {
        state.errors += 1;
    }
    state.statuses.set(input.status, (state.statuses.get(input.status) ?? 0) + 1);
    const safeDuration = Number.isFinite(input.durationMs) && input.durationMs >= 0 ? input.durationMs : 0;
    state.durationSumMs += safeDuration;
    for (const [idx, bound] of MEDIA_DURATION_BUCKETS_MS.entries()) {
        if (safeDuration <= bound) {
            state.buckets[idx]! += 1;
        }
    }
}

export function renderMediaTransformMetrics(): string {
    const lines: string[] = [
        "# HELP supacloud_media_transform_requests_total Total media transform requests by kind and cache outcome.",
        "# TYPE supacloud_media_transform_requests_total counter",
    ];
    for (const kind of ["image", "pdf", "video"] as const) {
        const s = mediaMetricState[kind];
        for (const outcome of ["hit", "l2_hit", "miss", "304", "error"] as const) {
            const count = s.outcomes[outcome];
            if (count > 0 || s.requests > 0) {
                lines.push(`supacloud_media_transform_requests_total{kind="${kind}",outcome="${outcome}"} ${count}`);
            }
        }
    }
    lines.push(
        "# HELP supacloud_media_transform_errors_total Total media transform error responses by kind and HTTP status.",
        "# TYPE supacloud_media_transform_errors_total counter",
    );
    for (const kind of ["image", "pdf", "video"] as const) {
        for (const [status, count] of mediaMetricState[kind].statuses) {
            if (status >= 400) {
                lines.push(`supacloud_media_transform_errors_total{kind="${kind}",status="${status}"} ${count}`);
            }
        }
    }
    lines.push(
        "# HELP supacloud_media_transform_duration_ms Media transform latency distribution in milliseconds.",
        "# TYPE supacloud_media_transform_duration_ms histogram",
    );
    for (const kind of ["image", "pdf", "video"] as const) {
        const s = mediaMetricState[kind];
        if (s.requests === 0) continue;
        for (const [idx, bound] of MEDIA_DURATION_BUCKETS_MS.entries()) {
            lines.push(`supacloud_media_transform_duration_ms_bucket{kind="${kind}",le="${bound}"} ${s.buckets[idx]}`);
        }
        lines.push(`supacloud_media_transform_duration_ms_bucket{kind="${kind}",le="+Inf"} ${s.requests}`);
        lines.push(`supacloud_media_transform_duration_ms_sum{kind="${kind}"} ${s.durationSumMs.toFixed(3)}`);
        lines.push(`supacloud_media_transform_duration_ms_count{kind="${kind}"} ${s.requests}`);
    }
    return lines.join("\n");
}

export function resetMediaTransformMetricsForTests(): void {
    for (const kind of ["image", "pdf", "video"] as const) {
        const s = mediaMetricState[kind];
        s.requests = 0;
        s.errors = 0;
        s.durationSumMs = 0;
        s.buckets.fill(0);
        s.outcomes = { hit: 0, l2_hit: 0, miss: 0, "304": 0, error: 0 };
        s.statuses.clear();
    }
}

export function isTransformL2CacheEnabled(): boolean {
    return process.env.SUPACLOUD_TRANSFORM_L2_CACHE_ENABLED === "true";
}

export interface L2CacheMetadata {
    contentType: string;
    etag: string;
    vary?: string;
    pdfPageCount?: string;
    videoDuration?: string;
    videoWidth?: string;
    videoHeight?: string;
    imageEngine: string;
}

export async function loadTransformL2Entry(
    cacheKey: string,
    downloadObject: (objectPath: string) => Promise<Response | null>,
): Promise<Omit<CachedTransformEntry, "expiresAt"> | null> {
    if (!isTransformL2CacheEnabled()) return null;
    try {
        const [metaRes, binRes] = await Promise.all([
            downloadObject(`_transform_cache/${cacheKey}.meta.json`),
            downloadObject(`_transform_cache/${cacheKey}.bin`),
        ]);
        if (!metaRes?.ok || !binRes?.ok) {
            await metaRes?.body?.cancel();
            await binRes?.body?.cancel();
            return null;
        }
        const meta = (await metaRes.json()) as L2CacheMetadata;
        const bytes = new Uint8Array(await binRes.arrayBuffer());
        if (!meta?.contentType || !meta?.etag || bytes.byteLength === 0) return null;
        return {
            bytes,
            contentType: meta.contentType,
            etag: meta.etag,
            ...(meta.vary ? { vary: meta.vary } : {}),
            ...(meta.pdfPageCount ? { pdfPageCount: meta.pdfPageCount } : {}),
            ...(meta.videoDuration ? { videoDuration: meta.videoDuration } : {}),
            ...(meta.videoWidth ? { videoWidth: meta.videoWidth } : {}),
            ...(meta.videoHeight ? { videoHeight: meta.videoHeight } : {}),
            imageEngine: meta.imageEngine || "supacloud-image/rust",
        };
    } catch {
        return null;
    }
}

export async function saveTransformL2Entry(
    cacheKey: string,
    entry: Omit<CachedTransformEntry, "expiresAt">,
    uploadObject: (objectPath: string, data: Uint8Array, contentType: string) => Promise<boolean>,
): Promise<void> {
    if (!isTransformL2CacheEnabled()) return;
    if (entry.bytes.byteLength === 0 || entry.bytes.byteLength > DEFAULT_MAX_SINGLE_ENTRY_BYTES) return;
    try {
        const meta: L2CacheMetadata = {
            contentType: entry.contentType,
            etag: entry.etag,
            imageEngine: entry.imageEngine,
            ...(entry.vary ? { vary: entry.vary } : {}),
            ...(entry.pdfPageCount ? { pdfPageCount: entry.pdfPageCount } : {}),
            ...(entry.videoDuration ? { videoDuration: entry.videoDuration } : {}),
            ...(entry.videoWidth ? { videoWidth: entry.videoWidth } : {}),
            ...(entry.videoHeight ? { videoHeight: entry.videoHeight } : {}),
        };
        await Promise.all([
            uploadObject(`_transform_cache/${cacheKey}.meta.json`, new TextEncoder().encode(JSON.stringify(meta)), "application/json"),
            uploadObject(`_transform_cache/${cacheKey}.bin`, entry.bytes, entry.contentType),
        ]);
    } catch {
        // L2 object-storage cache writes are strictly best-effort.
    }
}

function normalizeEtagToken(token: string): string {
    const trimmed = token.trim();
    return trimmed.startsWith("W/") ? trimmed.slice(2).trim() : trimmed;
}

export function matchesIfNoneMatch(
    ifNoneMatchHeader: string | null | undefined,
    etag: string,
): boolean {
    if (!ifNoneMatchHeader) return false;
    const trimmed = ifNoneMatchHeader.trim();
    if (!trimmed) return false;
    if (trimmed === "*") return true;
    const normalizedTarget = normalizeEtagToken(etag);
    return trimmed
        .split(",")
        .some((candidate) => normalizeEtagToken(candidate) === normalizedTarget);
}
