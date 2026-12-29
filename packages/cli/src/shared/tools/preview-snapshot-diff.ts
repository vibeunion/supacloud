import pixelmatch from "pixelmatch";
import { PNG } from "pngjs";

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

/**
 * Reads PNG width/height via `pngjs` with fast IHDR header fallback for header-only buffers.
 */
export function readPngDimensions(buf: Uint8Array): { readonly width: number; readonly height: number } | null {
    if (buf.length < 24) return null;
    for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
        if (buf[i] !== PNG_SIGNATURE[i]) return null;
    }
    try {
        const parsed = PNG.sync.read(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength));
        if (parsed.width > 0 && parsed.height > 0) {
            return { width: parsed.width, height: parsed.height };
        }
    } catch {
        // Fall back to 24-byte IHDR inspection when only the PNG header is provided.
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
 * Decodes any valid PNG (including palette/indexed colorType 3, 1/2/4/8/16-bit, Adam7 interlaced, and tRNS)
 * into tightly packed 8-bit RGBA pixels via `pngjs`.
 */
export function decodePngRgba(
    buf: Uint8Array,
): { readonly width: number; readonly height: number; readonly data: Uint8Array } | null {
    if (buf.length < 33) return null;
    for (let i = 0; i < PNG_SIGNATURE.length; i += 1) {
        if (buf[i] !== PNG_SIGNATURE[i]) return null;
    }
    try {
        const png = PNG.sync.read(Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength));
        const expectedBytes = png.width * png.height * 4;
        if (png.width <= 0 || png.height <= 0 || png.data.byteLength < expectedBytes) {
            return null;
        }
        const rgba = new Uint8Array(expectedBytes);
        rgba.set(new Uint8Array(png.data.buffer, png.data.byteOffset, expectedBytes));
        return { width: png.width, height: png.height, data: rgba };
    } catch {
        return null;
    }
}

/**
 * Encodes tightly packed RGBA pixels into an 8-bit RGBA PNG buffer via `pngjs`.
 */
export function encodePngRgba(width: number, height: number, rgba: Uint8Array): Uint8Array {
    const rowBytes = width * 4;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || rgba.length < height * rowBytes) {
        throw new Error(`Invalid RGBA dimensions (${width}x${height}, bytes=${rgba.length})`);
    }
    const png = new PNG({ width, height });
    png.data.set(rgba.subarray(0, height * rowBytes));
    const encoded = PNG.sync.write(png);
    const out = new Uint8Array(encoded.byteLength);
    out.set(new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength));
    return out;
}

/**
 * Computes perceptual pixel-level visual diff metrics and a highlighted PNG overlay between two PNG screenshots via `pixelmatch`.
 */
export function diffPngBuffers(
    baselinePng: Uint8Array,
    currentPng: Uint8Array,
    options?: { readonly channelThreshold?: number; readonly maxDiffRatio?: number },
): PixelDiffResult {
    const channelThreshold = Math.max(0, Math.min(255, Math.trunc(options?.channelThreshold ?? 16)));
    const threshold = Math.max(0, Math.min(1, channelThreshold / 255));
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
    const diffRgba = new Uint8Array(totalPixels * 4);
    const diffPixels = pixelmatch(
        base.data,
        curr.data,
        diffRgba,
        base.width,
        base.height,
        {
            threshold,
            includeAA: true,
            alpha: 0.25,
            diffColor: [255, 48, 96],
        },
    );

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
