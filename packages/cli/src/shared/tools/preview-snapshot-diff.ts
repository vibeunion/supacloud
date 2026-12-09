import { deflateSync, inflateSync } from "node:zlib";

export interface PreviewSnapshotMetadata {
    readonly name: string;
    readonly capturedAt: string;
    readonly title: string;
    readonly bodyTextLength: number;
    readonly testIds: readonly string[];
    readonly consoleErrorCount: number;
    readonly pageErrorCount: number;
    readonly hasViteErrorOverlay: boolean;
    readonly screenshotBytes: number;
    readonly screenshotSha256: string;
    readonly width?: number;
    readonly height?: number;
    readonly baselinePngPath?: string;
}

export interface BlankScreenAssessment {
    readonly isBlank: boolean;
    readonly isCrashed: boolean;
    readonly reasons: readonly string[];
}

export interface PixelDiffResult {
    readonly comparable: boolean;
    readonly dimensionMismatch: boolean;
    readonly width: number;
    readonly height: number;
    readonly totalPixels: number;
    readonly diffPixels: number;
    readonly diffRatio: number;
    readonly diffPercentage: number;
    readonly diffPng?: Uint8Array;
}

export interface PreviewSnapshotComparison {
    readonly baselineFound: boolean;
    readonly baselinePath: string;
    readonly regressed: boolean;
    readonly pixelHashChanged: boolean;
    readonly missingTestIds: readonly string[];
    readonly addedTestIds: readonly string[];
    readonly newErrorCountDelta: number;
    readonly bodyTextLengthRatio: number;
    readonly pixelDiffRatio?: number;
    readonly pixelDiffPercentage?: number;
    readonly diffPixels?: number;
    readonly totalPixels?: number;
    readonly dimensionMismatch?: boolean;
    readonly maxPixelDiffRatio?: number;
    readonly diffImagePath?: string;
    readonly reasons: readonly string[];
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] as const;

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i += 1) {
        let c = i;
        for (let k = 0; k < 8; k += 1) {
            c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[i] = c >>> 0;
    }
    return table;
})();

function crc32(bytes: Uint8Array): number {
    let crc = 0xffffffff;
    for (let i = 0; i < bytes.length; i += 1) {
        crc = (CRC32_TABLE[(crc ^ (bytes[i] ?? 0)) & 0xff] ?? 0) ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i += 1) {
        out[4 + i] = type.charCodeAt(i);
    }
    out.set(data, 8);
    const crcInput = out.subarray(4, 8 + data.length);
    view.setUint32(8 + data.length, crc32(crcInput), false);
    return out;
}

function paethPredictor(a: number, b: number, c: number): number {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) return a;
    if (pb <= pc) return b;
    return c;
}

/**
 * Reads PNG IHDR width/height directly without external image decoding dependencies.
 */
export function readPngDimensions(buf: Uint8Array): { readonly width: number; readonly height: number } | null {
    if (buf.length < 24) return null;
    for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
        if (buf[i] !== PNG_SIGNATURE[i]) return null;
    }
    if (buf[12] !== 0x49 || buf[13] !== 0x48 || buf[14] !== 0x44 || buf[15] !== 0x52) {
        return null;
    }
    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    const width = view.getUint32(16, false);
    const height = view.getUint32(20, false);
    return { width, height };
}

/**
 * Decodes an 8-bit non-interlaced PNG (color types 0, 2, 4, 6) to tightly packed RGBA pixels.
 */
export function decodePngRgba(
    buf: Uint8Array,
): { readonly width: number; readonly height: number; readonly data: Uint8Array } | null {
    if (buf.length < 33) return null;
    for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
        if (buf[i] !== PNG_SIGNATURE[i]) return null;
    }

    const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
    let offset = 8;
    let width = 0;
    let height = 0;
    let colorType = -1;
    const idatChunks: Uint8Array[] = [];
    let sawIhdr = false;
    let sawIend = false;

    while (offset + 12 <= buf.length) {
        const length = view.getUint32(offset, false);
        const type = String.fromCharCode(
            buf[offset + 4] ?? 0,
            buf[offset + 5] ?? 0,
            buf[offset + 6] ?? 0,
            buf[offset + 7] ?? 0,
        );
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        if (dataEnd + 4 > buf.length) return null;

        if (type === "IHDR") {
            if (length !== 13) return null;
            width = view.getUint32(dataStart, false);
            height = view.getUint32(dataStart + 4, false);
            const bitDepth = buf[dataStart + 8] ?? 0;
            colorType = buf[dataStart + 9] ?? 0;
            const compression = buf[dataStart + 10] ?? 0;
            const filter = buf[dataStart + 11] ?? 0;
            const interlace = buf[dataStart + 12] ?? 0;
            if (
                width === 0
                || height === 0
                || bitDepth !== 8
                || compression !== 0
                || filter !== 0
                || interlace !== 0
            ) {
                return null;
            }
            sawIhdr = true;
        } else if (type === "IDAT") {
            idatChunks.push(buf.subarray(dataStart, dataEnd));
        } else if (type === "IEND") {
            sawIend = true;
            break;
        }

        offset = dataEnd + 4;
    }

    if (!sawIhdr || !sawIend || idatChunks.length === 0) return null;

    const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : colorType === 0 ? 1 : 0;
    if (bpp === 0) return null;

    let totalIdatLen = 0;
    for (const part of idatChunks) totalIdatLen += part.length;
    const compressed = new Uint8Array(totalIdatLen);
    let writePos = 0;
    for (const part of idatChunks) {
        compressed.set(part, writePos);
        writePos += part.length;
    }

    let raw: Uint8Array;
    try {
        raw = new Uint8Array(inflateSync(compressed));
    } catch {
        return null;
    }

    const rowBytes = width * bpp;
    const expectedLen = height * (1 + rowBytes);
    if (raw.length < expectedLen) return null;

    const rgba = new Uint8Array(width * height * 4);
    let prevRow = new Uint8Array(rowBytes);
    let currRow = new Uint8Array(rowBytes);

    for (let y = 0; y < height; y += 1) {
        const scanStart = y * (1 + rowBytes);
        const filterType = raw[scanStart] ?? 0;
        const rowOffset = scanStart + 1;

        for (let i = 0; i < rowBytes; i += 1) {
            const rawByte = raw[rowOffset + i] ?? 0;
            const a = i >= bpp ? (currRow[i - bpp] ?? 0) : 0;
            const b = prevRow[i] ?? 0;
            const c = i >= bpp ? (prevRow[i - bpp] ?? 0) : 0;
            let recon: number;
            switch (filterType) {
                case 0:
                    recon = rawByte;
                    break;
                case 1:
                    recon = rawByte + a;
                    break;
                case 2:
                    recon = rawByte + b;
                    break;
                case 3:
                    recon = rawByte + ((a + b) >>> 1);
                    break;
                case 4:
                    recon = rawByte + paethPredictor(a, b, c);
                    break;
                default:
                    return null;
            }
            currRow[i] = recon & 0xff;
        }

        const dstRow = y * width * 4;
        if (bpp === 4) {
            rgba.set(currRow, dstRow);
        } else if (bpp === 3) {
            for (let x = 0; x < width; x += 1) {
                const s = x * 3;
                const d = dstRow + x * 4;
                rgba[d] = currRow[s] ?? 0;
                rgba[d + 1] = currRow[s + 1] ?? 0;
                rgba[d + 2] = currRow[s + 2] ?? 0;
                rgba[d + 3] = 255;
            }
        } else if (bpp === 2) {
            for (let x = 0; x < width; x += 1) {
                const s = x * 2;
                const d = dstRow + x * 4;
                const luma = currRow[s] ?? 0;
                rgba[d] = luma;
                rgba[d + 1] = luma;
                rgba[d + 2] = luma;
                rgba[d + 3] = currRow[s + 1] ?? 255;
            }
        } else {
            for (let x = 0; x < width; x += 1) {
                const d = dstRow + x * 4;
                const luma = currRow[x] ?? 0;
                rgba[d] = luma;
                rgba[d + 1] = luma;
                rgba[d + 2] = luma;
                rgba[d + 3] = 255;
            }
        }

        const swap = prevRow;
        prevRow = currRow;
        currRow = swap;
    }

    return { width, height, data: rgba };
}

/**
 * Encodes tightly packed RGBA pixels into an 8-bit RGBA PNG buffer.
 */
export function encodePngRgba(width: number, height: number, rgba: Uint8Array): Uint8Array {
    const rowBytes = width * 4;
    if (width <= 0 || height <= 0 || rgba.length < height * rowBytes) {
        throw new Error(`Invalid RGBA dimensions (${width}x${height}, bytes=${rgba.length})`);
    }
    const raw = new Uint8Array(height * (1 + rowBytes));
    for (let y = 0; y < height; y += 1) {
        const dst = y * (1 + rowBytes);
        raw[dst] = 0; // filter None
        const srcStart = y * rowBytes;
        raw.set(rgba.subarray(srcStart, srcStart + rowBytes), dst + 1);
    }

    const ihdr = new Uint8Array(13);
    const ihdrView = new DataView(ihdr.buffer);
    ihdrView.setUint32(0, width, false);
    ihdrView.setUint32(4, height, false);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    const compressed = new Uint8Array(deflateSync(raw));
    const ihdrChunk = makePngChunk("IHDR", ihdr);
    const idatChunk = makePngChunk("IDAT", compressed);
    const iendChunk = makePngChunk("IEND", new Uint8Array(0));

    const totalLen = PNG_SIGNATURE.length + ihdrChunk.length + idatChunk.length + iendChunk.length;
    const png = new Uint8Array(totalLen);
    let pos = 0;
    png.set(PNG_SIGNATURE, pos);
    pos += PNG_SIGNATURE.length;
    png.set(ihdrChunk, pos);
    pos += ihdrChunk.length;
    png.set(idatChunk, pos);
    pos += idatChunk.length;
    png.set(iendChunk, pos);
    return png;
}

/**
 * Computes pixel-level visual diff metrics and a highlighted PNG overlay between two PNG screenshots.
 */
export function diffPngBuffers(
    baselinePng: Uint8Array,
    currentPng: Uint8Array,
    options?: { readonly channelThreshold?: number; readonly maxDiffRatio?: number },
): PixelDiffResult {
    const channelThreshold = Math.max(0, Math.min(255, Math.trunc(options?.channelThreshold ?? 16)));
    const base = decodePngRgba(baselinePng);
    const curr = decodePngRgba(currentPng);
    if (!base || !curr) {
        return {
            comparable: false,
            dimensionMismatch: false,
            width: 0,
            height: 0,
            totalPixels: 0,
            diffPixels: 0,
            diffRatio: 0,
            diffPercentage: 0,
        };
    }

    if (base.width !== curr.width || base.height !== curr.height) {
        const totalPixels = Math.max(base.width * base.height, curr.width * curr.height);
        return {
            comparable: true,
            dimensionMismatch: true,
            width: curr.width,
            height: curr.height,
            totalPixels,
            diffPixels: totalPixels,
            diffRatio: 1,
            diffPercentage: 100,
        };
    }

    const totalPixels = base.width * base.height;
    let diffPixels = 0;
    const diffRgba = new Uint8Array(totalPixels * 4);

    for (let i = 0; i < totalPixels; i += 1) {
        const idx = i * 4;
        const r1 = base.data[idx] ?? 0;
        const g1 = base.data[idx + 1] ?? 0;
        const b1 = base.data[idx + 2] ?? 0;
        const a1 = base.data[idx + 3] ?? 0;

        const r2 = curr.data[idx] ?? 0;
        const g2 = curr.data[idx + 1] ?? 0;
        const b2 = curr.data[idx + 2] ?? 0;
        const a2 = curr.data[idx + 3] ?? 0;

        const maxDelta = Math.max(
            Math.abs(r1 - r2),
            Math.abs(g1 - g2),
            Math.abs(b1 - b2),
            Math.abs(a1 - a2),
        );

        if (maxDelta > channelThreshold) {
            diffPixels += 1;
            diffRgba[idx] = 255;
            diffRgba[idx + 1] = 48;
            diffRgba[idx + 2] = 96;
            diffRgba[idx + 3] = 255;
        } else {
            const dimmed = Math.round((0.299 * r2 + 0.587 * g2 + 0.114 * b2) * 0.25);
            diffRgba[idx] = dimmed;
            diffRgba[idx + 1] = dimmed;
            diffRgba[idx + 2] = dimmed;
            diffRgba[idx + 3] = 255;
        }
    }

    const diffRatio = totalPixels > 0 ? Number((diffPixels / totalPixels).toFixed(6)) : 0;
    const diffPercentage = totalPixels > 0 ? Number(((diffPixels * 100) / totalPixels).toFixed(2)) : 0;
    const diffPng = diffPixels > 0 ? encodePngRgba(base.width, base.height, diffRgba) : undefined;

    return {
        comparable: true,
        dimensionMismatch: false,
        width: base.width,
        height: base.height,
        totalPixels,
        diffPixels,
        diffRatio,
        diffPercentage,
        ...(diffPng ? { diffPng } : {}),
    };
}

/**
 * Flags blank screens, 0px renders, Vite error overlays, and uncaught page crashes.
 */
export function detectBlankOrCrashedScreen(input: {
    readonly bodyTextSnippet: string;
    readonly testIds?: readonly string[];
    readonly consoleErrors: readonly string[];
    readonly pageErrors: readonly string[];
    readonly hasViteErrorOverlay?: boolean;
    readonly width?: number;
}): BlankScreenAssessment {
    const reasons: string[] = [];
    const isCrashed = input.hasViteErrorOverlay === true || input.pageErrors.length > 0;
    if (input.hasViteErrorOverlay === true) {
        reasons.push("Vite error overlay detected in preview DOM");
    }
    if (input.pageErrors.length > 0) {
        reasons.push(`Uncaught page error(s) detected: ${input.pageErrors.length}`);
    }

    const trimmedLen = input.bodyTextSnippet.trim().length;
    const testIdCount = input.testIds?.length ?? 0;
    const zeroWidth = input.width === 0;
    const isBlank = (trimmedLen < 8 && testIdCount === 0) || zeroWidth;
    if (trimmedLen < 8 && testIdCount === 0) {
        reasons.push("Rendered DOM appears blank (empty body text and zero data-testid elements)");
    }
    if (zeroWidth) {
        reasons.push("Captured screenshot width is 0px");
    }

    return {
        isBlank,
        isCrashed,
        reasons,
    };
}

/**
 * Compares a fresh preview snapshot against a stored baseline snapshot JSON and optional PNG pixel diff.
 */
export function comparePreviewSnapshots(
    baseline: PreviewSnapshotMetadata,
    current: PreviewSnapshotMetadata,
    baselinePath: string,
    pixelDiff?: {
        readonly result: PixelDiffResult;
        readonly maxPixelDiffRatio: number;
        readonly diffImagePath?: string;
    },
): PreviewSnapshotComparison {
    const pixelHashChanged = Boolean(
        baseline.screenshotSha256
        && current.screenshotSha256
        && baseline.screenshotSha256 !== current.screenshotSha256,
    );

    const baselineSet = new Set(baseline.testIds);
    const currentSet = new Set(current.testIds);
    const missingTestIds = baseline.testIds.filter((id) => !currentSet.has(id));
    const addedTestIds = current.testIds.filter((id) => !baselineSet.has(id));

    const baselineErrors = baseline.consoleErrorCount + baseline.pageErrorCount;
    const currentErrors = current.consoleErrorCount + current.pageErrorCount;
    const newErrorCountDelta = currentErrors - baselineErrors;

    const bodyTextLengthRatio = baseline.bodyTextLength > 0
        ? Number((current.bodyTextLength / baseline.bodyTextLength).toFixed(3))
        : 1;

    const reasons: string[] = [];
    if (current.hasViteErrorOverlay) {
        reasons.push("Vite error overlay appeared relative to baseline");
    }
    if (newErrorCountDelta > 0) {
        reasons.push(`Console/page errors increased by ${newErrorCountDelta}`);
    }
    if (missingTestIds.length > 0) {
        reasons.push(`Missing UI data-testid hook(s): ${missingTestIds.join(", ")}`);
    }
    if (baseline.bodyTextLength >= 40 && current.bodyTextLength < Math.floor(baseline.bodyTextLength * 0.25)) {
        reasons.push(`Visible body text collapsed (${current.bodyTextLength} vs baseline ${baseline.bodyTextLength} chars)`);
    }
    if (current.width === 0) {
        reasons.push("Captured screenshot width collapsed to 0px");
    }

    const diffMeta = pixelDiff?.result.comparable
        ? {
            pixelDiffRatio: pixelDiff.result.diffRatio,
            pixelDiffPercentage: pixelDiff.result.diffPercentage,
            diffPixels: pixelDiff.result.diffPixels,
            totalPixels: pixelDiff.result.totalPixels,
            dimensionMismatch: pixelDiff.result.dimensionMismatch,
            maxPixelDiffRatio: pixelDiff.maxPixelDiffRatio,
            ...(pixelDiff.diffImagePath ? { diffImagePath: pixelDiff.diffImagePath } : {}),
        }
        : {};

    if (pixelDiff?.result.comparable) {
        if (pixelDiff.result.dimensionMismatch) {
            reasons.push(`Screenshot dimensions changed (${baseline.width ?? "?"}x${baseline.height ?? "?"} -> ${pixelDiff.result.width}x${pixelDiff.result.height})`);
        } else if (pixelDiff.result.diffRatio > pixelDiff.maxPixelDiffRatio) {
            reasons.push(
                `Visual pixel diff ${pixelDiff.result.diffPercentage}% exceeded tolerance ${(pixelDiff.maxPixelDiffRatio * 100).toFixed(2)}%`,
            );
        }
    }

    return {
        baselineFound: true,
        baselinePath,
        regressed: reasons.length > 0,
        pixelHashChanged,
        missingTestIds,
        addedTestIds,
        newErrorCountDelta,
        bodyTextLengthRatio,
        ...diffMeta,
        reasons,
    };
}
