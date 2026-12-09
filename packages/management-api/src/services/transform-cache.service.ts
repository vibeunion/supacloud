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
