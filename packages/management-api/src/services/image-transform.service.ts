import { createHash } from "node:crypto";
import { config } from "../config";
import { safeOutboundFetch } from "../utils/outbound-http";

export type ImageTransformQuery = Record<string, unknown>;

export type ImageTransformSource = {
    bytes: ArrayBuffer;
    contentType: string;
};

export type ImageTransformOperation = "standard" | "smartcrop" | "watermark" | "blur" | "info" | "thumbnail" | "auto";

export type ImageTransformRequest = {
    path: string;
    outputFormat: string | null;
    preserveOriginFormat?: boolean;
};

export class ImageTransformRequestError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "ImageTransformRequestError";
    }
}

export const DEFAULT_IMAGE_TRANSFORM_MAX_BYTES = 64 * 1024 * 1024;
export const DEFAULT_IMAGE_TRANSFORM_URL_MAX_BYTES = 256 * 1024 * 1024;
export const MAX_IMAGE_TRANSFORM_URL_BYTES = 2 * 1024 * 1024 * 1024;

export const PUBLIC_IMAGE_TRANSFORM_CACHE_CONTROL =
    "public, max-age=3600, stale-while-revalidate=86400";

const IMAGE_TRANSFORM_URL = config.imageTransformUrl.replace(/\/+$/, "");

const SUPPORTED_FORMATS = new Set(["avif", "jpeg", "jpg", "png", "webp", "gif", "bmp", "tiff", "tif"]);
const SUPPORTED_QUERY_KEYS = new Set([
    "width", "height", "resize", "format", "quality",
    "fit_in", "full_fit_in", "stretch",
    "flip", "flip_h", "flip_v",
    "grayscale", "invert", "blur", "sigma", "sharpen",
    "rotate", "brightness", "contrast",
    "smartcrop", "smart",
    "upscale", "no_upscale",
    "trim", "trim_side", "trim_tolerance",
    "padding", "background", "background_color",
    "pixelate", "saturation",
    "max_bytes", "png_options", "jpeg_options", "webp_options", "avif_options",
    "strip_metadata", "strip_icc", "strip_exif",
    "gravity", "crop", "dpr", "zoom",
    "extend", "extend_aspect_ratio",
    "resize_filter", "resizing_algorithm", "resizing_type",
    "min_width", "min_height", "auto_rotate",
    "adjust", "gamma", "monochrome", "duotone", "colorize",
    "unsharp_masking", "hue", "modulate", "bitdepth",
    "video_thumbnail_second", "vts",
    "page", "dpi", "pdf_dpi", "maxWidth", "max_width",
    "watermark", "text", "font", "opacity", "text_color", "text_x", "text_y",
    "text_width", "text_align", "text_justify", "text_wrap",
    "image", "wm", "wm_text", "wm_image", "wm_opacity",
    "wm_gravity", "wm_dx", "wm_dy", "wm_width", "wm_height",
]);

// Kept below common HTTP header limits; the watermark travels as base64 in a
// header so the source image can stay a plain POST body.
const MAX_WATERMARK_BYTES = 256 * 1024;

function allowedWatermarkOrigins(): Set<string> {
    return new Set((process.env.SUPACLOUD_IMAGE_WATERMARK_ALLOWED_ORIGINS || "")
        .split(",")
        .map((value) => value.trim().replace(/\/+$/, "").toLowerCase())
        .filter(Boolean));
}

function queryString(query: ImageTransformQuery, key: string): string | undefined {
    const value = query[key];
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        return String(value);
    }
    return undefined;
}

function positiveInteger(query: ImageTransformQuery, key: string): number | undefined {
    const value = Number(queryString(query, key));
    if (!Number.isInteger(value) || value < 0 || value > 10000) return undefined;
    return value;
}

function enabled(query: ImageTransformQuery, key: string): boolean {
    const value = query[key];
    return value === true || value === 1 || value === "1" || value === "true";
}

function negotiatedFormat(query: ImageTransformQuery, accept: string | undefined): string | undefined {
    const requested = queryString(query, "format")?.toLowerCase();
    if (requested) return undefined;
    const normalized = accept?.toLowerCase() || "";
    if (normalized.includes("image/avif")) return "avif";
    if (normalized.includes("image/webp")) return "webp";
    return undefined;
}

export function imageTransformEtag(sourceVersion: string, request: ImageTransformRequest): string {
    const digest = createHash("sha256")
        .update(sourceVersion)
        .update("\0")
        .update(request.path)
        .digest("base64url");
    return `"supacloud-image-${digest}"`;
}

export function imageTransformUsesAccept(query: ImageTransformQuery): boolean {
    return queryString(query, "format") === undefined;
}

export function resolveImageTransformMaxBytes(
    value = process.env.SUPACLOUD_IMAGE_TRANSFORM_MAX_BYTES,
): number {
    const configured = Number(value);
    return Number.isSafeInteger(configured) && configured > 0 && configured <= DEFAULT_IMAGE_TRANSFORM_MAX_BYTES
        ? configured
        : DEFAULT_IMAGE_TRANSFORM_MAX_BYTES;
}

export function resolveImageTransformUrlMaxBytes(
    value = process.env.SUPACLOUD_IMAGE_TRANSFORM_URL_MAX_BYTES,
): number {
    const configured = Number(value);
    return Number.isSafeInteger(configured) && configured > 0 && configured <= MAX_IMAGE_TRANSFORM_URL_BYTES
        ? configured
        : DEFAULT_IMAGE_TRANSFORM_URL_MAX_BYTES;
}

export function resolveTransformSnapBuckets(
    raw = process.env.SUPACLOUD_IMAGE_TRANSFORM_SNAP_WIDTHS,
): number[] {
    if (!raw || !raw.trim()) return [];
    const parsed = raw
        .split(",")
        .map((item) => Number(item.trim()))
        .filter((n) => Number.isSafeInteger(n) && n >= 1 && n <= 10000);
    return Array.from(new Set(parsed)).sort((a, b) => a - b);
}

export function snapDimension(value: number, buckets = resolveTransformSnapBuckets()): number {
    if (!Number.isFinite(value) || value <= 0 || buckets.length === 0) return value;
    for (const bucket of buckets) {
        if (bucket >= value) return bucket;
    }
    return buckets[buckets.length - 1]!;
}

function combineAbortSignal(callerSignal?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(resolveImageTransformTimeoutMs());
    if (!callerSignal) return timeoutSignal;
    if (typeof AbortSignal.any === "function") {
        return AbortSignal.any([callerSignal, timeoutSignal]);
    }
    if (callerSignal.aborted) return callerSignal;
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    callerSignal.addEventListener("abort", onAbort, { once: true });
    timeoutSignal.addEventListener("abort", onAbort, { once: true });
    return controller.signal;
}

const DEFAULT_IMAGE_TRANSFORM_TIMEOUT_MS = 60_000;

export function resolveImageTransformTimeoutMs(
    value = process.env.SUPACLOUD_IMAGE_TRANSFORM_TIMEOUT_MS,
): number {
    const configured = Number(value);
    return Number.isSafeInteger(configured) && configured >= 1_000 && configured <= 300_000
        ? configured
        : DEFAULT_IMAGE_TRANSFORM_TIMEOUT_MS;
}

export function classifyPdfProcessingErrorCode(message: string, statusCode: number): string {
    if (
        message.includes("PDF_PASSWORD_REQUIRED")
        || /incorrect password|password-protected|encrypted/i.test(message)
    ) {
        return "PDF_PASSWORD_REQUIRED";
    }
    return String(statusCode);
}

function filter(name: string, args: string[] = []): string {
    return args.length > 0
        ? `${name}(${args.map((value) => encodeURIComponent(value)).join(",")})`
        : `${name}()`;
}

function normalizeFormat(query: ImageTransformQuery): string | null {
    const value = queryString(query, "format")?.toLowerCase();
    if (!value || value === "origin") return null;
    if (value === "jpg") return "jpeg";
    if (value === "tif") return "tiff";
    if (!SUPPORTED_FORMATS.has(value)) return "webp";
    return value;
}

function outputMimeType(format: string | null, sourceContentType?: string): string | undefined {
    if (!format) return sourceContentType;
    if (format === "jpeg") return "image/jpeg";
    if (format === "tiff") return "image/tiff";
    return `image/${format}`;
}

/**
 * The native service implements the Supabase-compatible resize/format/quality
 * path and imgproxy-style filters. Unimplemented Pro-only parameters (such as
 * `blurhash` or `thumbhash`) are dropped so a transform degrades gracefully
 * instead of failing the whole request. Values that are supported but invalid
 * still fail fast.
 */
export function stripUnsupportedImageTransformParams(query: ImageTransformQuery): ImageTransformQuery {
    const filtered: ImageTransformQuery = {};
    for (const [key, value] of Object.entries(query)) {
        if (SUPPORTED_QUERY_KEYS.has(key)) filtered[key] = value;
    }
    return filtered;
}

export function assertSupportedImageTransform(query: ImageTransformQuery): void {

    const format = queryString(query, "format")?.toLowerCase();
    if (format && format !== "origin" && !SUPPORTED_FORMATS.has(format)) {
        throw new ImageTransformRequestError(`Unsupported image format: ${format}`);
    }

    const resize = queryString(query, "resize")?.toLowerCase();
    if (resize && !["cover", "contain", "fill", "embed"].includes(resize)) {
        throw new ImageTransformRequestError(`Unsupported resize mode: ${resize}`);
    }

    const rotateRaw = queryString(query, "rotate");
    if (rotateRaw !== undefined && ![0, 90, 180, 270].includes(Number(rotateRaw))) {
        throw new ImageTransformRequestError("rotate must be 0, 90, 180 or 270");
    }

    const qualityRaw = queryString(query, "quality");
    if (qualityRaw !== undefined) {
        const quality = Number(qualityRaw);
        if (!Number.isInteger(quality) || quality < 0 || quality > 100) {
            throw new ImageTransformRequestError("quality must be an integer from 0 to 100");
        }
    }

    const bitdepthRaw = queryString(query, "bitdepth");
    if (bitdepthRaw !== undefined) {
        const depth = Number(bitdepthRaw);
        if (!Number.isInteger(depth) || depth < 1 || depth > 8) {
            throw new ImageTransformRequestError("bitdepth must be an integer from 1 to 8");
        }
    }

    const hueRaw = queryString(query, "hue");
    if (hueRaw !== undefined) {
        const hue = Number(hueRaw);
        if (!Number.isFinite(hue)) {
            throw new ImageTransformRequestError("hue must be a finite number");
        }
    }

    for (const key of ["video_thumbnail_second", "vts"] as const) {
        const raw = queryString(query, key);
        if (raw === undefined) continue;
        const second = Number(raw);
        if (!Number.isFinite(second) || second < 0) {
            throw new ImageTransformRequestError("video_thumbnail_second must be a non-negative number");
        }
    }

    for (const key of ["width", "height", "maxWidth", "max_width"]) {
        const raw = queryString(query, key);
        if (raw === undefined) continue;
        const value = Number(raw);
        if (!Number.isInteger(value) || value < 0 || value > 10000) {
            throw new ImageTransformRequestError(`${key} must be an integer from 0 to 10000`);
        }
    }

    const pageRaw = queryString(query, "page");
    if (pageRaw !== undefined) {
        const page = Number(pageRaw);
        if (!Number.isInteger(page) || page < 1 || page > 10000) {
            throw new ImageTransformRequestError("page must be an integer from 1 to 10000");
        }
    }

    for (const key of ["dpi", "pdf_dpi"] as const) {
        const dpiRaw = queryString(query, key);
        if (dpiRaw === undefined) continue;
        const dpi = Number(dpiRaw);
        if (!Number.isInteger(dpi) || dpi < 36 || dpi > 600) {
            throw new ImageTransformRequestError("dpi must be an integer from 36 to 600");
        }
    }

    const watermarkUrl = queryString(query, "image") || queryString(query, "wm_image");
    if (watermarkUrl) {
        let origin = "";
        try {
            origin = new URL(watermarkUrl).origin.toLowerCase();
        } catch {
            throw new ImageTransformRequestError("Watermark image URL is invalid");
        }
        if (!allowedWatermarkOrigins().has(origin)) {
            throw new ImageTransformRequestError("Remote watermark images are not allowed");
        }
    }
}

function normalizeDimensions(
    query: ImageTransformQuery,
    operation: ImageTransformOperation,
): [number | undefined, number | undefined] {
    const defaultSize = operation === "thumbnail" ? 150 : undefined;
    return [
        positiveInteger(query, "width") ?? defaultSize,
        positiveInteger(query, "height"),
    ];
}

export function buildImageTransformRequest(
    query: ImageTransformQuery,
    operation: ImageTransformOperation = "standard",
    accept?: string,
): ImageTransformRequest {
    query = stripUnsupportedImageTransformParams(query);
    const resizeRaw = queryString(query, "resize")?.toLowerCase();
    if (operation === "auto" && resizeRaw === "smartcrop") {
        query = { ...query, smartcrop: true, resize: "cover" };
    }
    assertSupportedImageTransform(query);
    const preserveOriginFormat = queryString(query, "format")?.toLowerCase() === "origin";
    const negotiated = preserveOriginFormat ? undefined : negotiatedFormat(query, accept);
    if (negotiated && queryString(query, "format") === undefined) {
        query = { ...query, format: negotiated };
    }

    const watermarkKeys = [
        "watermark", "text", "font", "opacity", "text_color", "text_x", "text_y",
        "text_width", "text_align", "text_justify", "text_wrap",
        "image", "wm", "wm_text", "wm_image", "wm_opacity",
        "wm_gravity", "wm_dx", "wm_dy", "wm_width", "wm_height",
    ];
    const hasWatermarkParams = watermarkKeys.some((key) => query[key] !== undefined);
    const hasSmartcropParams = query.smartcrop !== undefined || query.smart !== undefined;
    if (operation !== "watermark" && operation !== "auto" && hasWatermarkParams) {
        throw new ImageTransformRequestError("Watermark parameters require the watermark transform operation");
    }
    if (operation !== "smartcrop" && operation !== "auto" && hasSmartcropParams) {
        throw new ImageTransformRequestError("Smartcrop parameters require the smartcrop transform operation");
    }

    const useSmartcrop = operation === "smartcrop"
        || (operation === "auto" && (enabled(query, "smartcrop") || enabled(query, "smart")));
    const useWatermark = operation === "watermark" || (operation === "auto" && hasWatermarkParams);

    const parts: string[] = [];
    if (operation === "info") parts.push("meta");
    if (useSmartcrop) parts.push("smart");

    const snapBuckets = resolveTransformSnapBuckets();
    const rawMaxWidth = positiveInteger(query, "maxWidth") ?? positiveInteger(query, "max_width");
    const maxWidth = rawMaxWidth !== undefined && snapBuckets.length > 0
        ? snapDimension(rawMaxWidth, snapBuckets)
        : rawMaxWidth;
    const [normalizedWidth, height] = normalizeDimensions(query, operation);
    const snappedWidth = normalizedWidth !== undefined && snapBuckets.length > 0
        ? snapDimension(normalizedWidth, snapBuckets)
        : normalizedWidth;
    const width = snappedWidth ?? maxWidth;
    const usedMaxWidth = snappedWidth === undefined && maxWidth !== undefined;
    const resize = queryString(query, "resize")?.toLowerCase()
        || (operation === "thumbnail" || usedMaxWidth ? "contain" : "cover");
    const fitIn = enabled(query, "fit_in") || resize === "contain" || resize === "embed";
    const stretch = resize === "fill" || enabled(query, "stretch");
    const flipHorizontal = queryString(query, "flip") === "horizontal"
        || queryString(query, "flip") === "both"
        || enabled(query, "flip_h");
    const flipVertical = queryString(query, "flip") === "vertical"
        || queryString(query, "flip") === "both"
        || enabled(query, "flip_v");

    if (enabled(query, "full_fit_in")) parts.push("full-fit-in");
    else if (fitIn) parts.push("fit-in");
    else if (stretch) parts.push("stretch");

    if (width !== undefined || height !== undefined) {
        const widthPart = width === undefined ? "0" : `${flipHorizontal ? "-" : ""}${width}`;
        const heightPart = height === undefined ? "0" : `${flipVertical ? "-" : ""}${height}`;
        parts.push(`${widthPart}x${heightPart}`);
    }

    const filters: string[] = [];
    if (operation !== "info") {
        if (!preserveOriginFormat) {
            filters.push(filter("format", [normalizeFormat(query) || "webp"]));
        }
        const quality = Number(queryString(query, "quality") ?? "80");
        filters.push(filter("quality", [String(Math.min(100, Math.max(0, Math.round(quality))))]));
    }
    if (enabled(query, "grayscale")) filters.push(filter("grayscale"));
    if (enabled(query, "invert")) filters.push(filter("invert"));
    if (queryString(query, "rotate") !== undefined) {
        filters.push(filter("rotate", [queryString(query, "rotate")!]));
    }
    if (queryString(query, "sharpen") !== undefined) {
        filters.push(filter("sharpen", [queryString(query, "sharpen")!]));
    }
    const blur = queryString(query, "blur") || queryString(query, "sigma");
    if (blur !== undefined) filters.push(filter("blur", [blur]));
    if (queryString(query, "brightness") !== undefined) {
        filters.push(filter("brightness", [queryString(query, "brightness")!]));
    }
    if (queryString(query, "contrast") !== undefined) {
        filters.push(filter("contrast", [queryString(query, "contrast")!]));
    }
    if (queryString(query, "saturation") !== undefined) {
        filters.push(filter("saturation", [queryString(query, "saturation")!]));
    }
    if (queryString(query, "pixelate") !== undefined) {
        filters.push(filter("pixelate", [queryString(query, "pixelate")!]));
    }
    if (queryString(query, "trim") !== undefined || queryString(query, "trim_tolerance") !== undefined) {
        filters.push(filter("trim", [
            queryString(query, "trim_tolerance") || queryString(query, "trim") || "10",
            queryString(query, "trim_side") || "",
        ]));
    }
    if (queryString(query, "padding") !== undefined) {
        filters.push(filter("padding", [queryString(query, "padding")!]));
    }
    const background = queryString(query, "background") || queryString(query, "background_color");
    if (background !== undefined) {
        filters.push(filter("background", [background]));
    }
    if (queryString(query, "max_bytes") !== undefined) {
        filters.push(filter("max_bytes", [queryString(query, "max_bytes")!]));
    }
    if (enabled(query, "upscale")) {
        filters.push(filter("upscale", ["1"]));
    } else if (enabled(query, "no_upscale") || usedMaxWidth) {
        filters.push(filter("no_upscale", ["1"]));
    }
    if (queryString(query, "png_options") !== undefined) {
        filters.push(filter("png_options", [queryString(query, "png_options")!]));
    }
    const passthroughFilters = [
        "gravity", "crop", "dpr", "zoom",
        "resize_filter", "resizing_algorithm", "resizing_type",
        "min_width", "min_height",
        "adjust", "gamma",
        "jpeg_options", "webp_options", "avif_options",
    ] as const;
    for (const key of passthroughFilters) {
        const value = queryString(query, key);
        if (value !== undefined) filters.push(filter(key, [value]));
    }
    for (const key of ["extend", "extend_aspect_ratio", "auto_rotate"] as const) {
        if (query[key] !== undefined) filters.push(filter(key, [query[key] === true || query[key] === "true" || query[key] === "1" ? "1" : "0"]));
    }
    for (const key of ["monochrome", "duotone", "colorize", "unsharp_masking", "hue", "modulate", "bitdepth"] as const) {
        const value = queryString(query, key);
        if (value !== undefined) filters.push(filter(key, [value]));
    }
    const videoSecond = queryString(query, "video_thumbnail_second") ?? queryString(query, "vts");
    if (videoSecond !== undefined) {
        filters.push(filter("vts", [videoSecond]));
    }
    const pageNumber = positiveInteger(query, "page");
    if (pageNumber !== undefined) {
        filters.push(filter("page", [String(pageNumber - 1)]));
    }
    const pdfDpi = queryString(query, "dpi") ?? queryString(query, "pdf_dpi");
    if (pdfDpi !== undefined) {
        filters.push(filter("dpi", [pdfDpi]));
    }
    for (const stripKey of ["strip_metadata", "strip_icc", "strip_exif"] as const) {
        if (enabled(query, stripKey)) filters.push(filter(stripKey, ["1"]));
    }
    if (useWatermark) {
        const text = queryString(query, "text")
            || queryString(query, "watermark")
            || queryString(query, "wm")
            || queryString(query, "wm_text");
        if (text !== undefined) {
            filters.push(filter("text", [
                `b64:${Buffer.from(text, "utf8").toString("base64url")}`,
                queryString(query, "text_x") || queryString(query, "wm_dx") || "center",
                queryString(query, "text_y") || queryString(query, "wm_dy") || "bottom",
                queryString(query, "font") || "sans bold 14",
                queryString(query, "text_color") || "white",
                String(Math.round(Number(queryString(query, "opacity") ?? queryString(query, "wm_opacity") ?? "0.3") * 100)),
                "",
                queryString(query, "text_width") || "0",
                queryString(query, "text_align") || "low",
                queryString(query, "text_justify") || "false",
                queryString(query, "text_wrap") || "word",
            ]));
        }
        const watermarkImage = queryString(query, "image") || queryString(query, "wm_image");
        if (watermarkImage) {
            filters.push(filter("watermark", [
                `b64:${watermarkImage}`,
                queryString(query, "wm_x") || queryString(query, "wm_dx") || "center",
                queryString(query, "wm_y") || queryString(query, "wm_dy") || "bottom",
                String(Math.round(Number(queryString(query, "opacity") ?? queryString(query, "wm_opacity") ?? "0.3") * 100)),
                queryString(query, "wm_width") || "none",
                queryString(query, "wm_height") || "none",
            ]));
        }
    }

    const filterSegment = filters.length > 0 ? `filters:${filters.join(":")}` : "";
    if (filterSegment) parts.push(filterSegment);
    if (parts.length === 0 && operation !== "info") {
        parts.push(preserveOriginFormat ? "filters:quality(80)" : "filters:format(webp):quality(80)");
    }

    const outputFormat = operation === "info" || preserveOriginFormat
        ? null
        : normalizeFormat(query) || "webp";
    return {
        path: `/${parts.join("/")}/`,
        outputFormat,
        ...(preserveOriginFormat ? { preserveOriginFormat: true } : {}),
    };
}

async function resolveWatermarkImage(query: ImageTransformQuery): Promise<Uint8Array | undefined> {
    const url = queryString(query, "image") || queryString(query, "wm_image");
    if (!url) return undefined;
    const response = await safeOutboundFetch(url, {
        signal: AbortSignal.timeout(10_000),
    }, {
        maxResponseBytes: MAX_WATERMARK_BYTES,
        maxRedirects: 3,
    });
    if (!response.ok) {
        throw new ImageTransformRequestError("Watermark image could not be downloaded");
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_WATERMARK_BYTES) {
        throw new ImageTransformRequestError("Watermark image is too large");
    }
    return bytes;
}

export async function runImageTransformWithRequest(
    query: ImageTransformQuery,
    source: ImageTransformSource,
    operation: ImageTransformOperation = "standard",
    options: { accept?: string; watermarkImage?: Uint8Array; skipPdfPageCount?: boolean; signal?: AbortSignal } = {},
): Promise<{ request: ImageTransformRequest; response: Response }> {
    const request = buildImageTransformRequest(query, operation, options.accept);
    const watermarkImage = options.watermarkImage ?? await resolveWatermarkImage(query);
    const acceptHeader = !request.preserveOriginFormat && options.accept ? options.accept : undefined;
    const response = await fetch(`${IMAGE_TRANSFORM_URL}${request.path}`, {
        method: "POST",
        headers: {
            "Content-Type": source.contentType,
            ...(acceptHeader ? { Accept: acceptHeader } : {}),
            ...(options.skipPdfPageCount ? { "X-SupaCloud-Skip-Pdf-Page-Count": "1" } : {}),
            ...(watermarkImage ? { "X-SupaCloud-Watermark-Image": Buffer.from(watermarkImage).toString("base64") } : {}),
        },
        body: source.bytes,
        signal: combineAbortSignal(options.signal),
    });
    return { request, response };
}

export async function runImageTransformFromUrl(
    query: ImageTransformQuery,
    sourceUrl: string,
    contentType: string,
    operation: ImageTransformOperation = "standard",
    options: { accept?: string; watermarkImage?: Uint8Array; skipPdfPageCount?: boolean; signal?: AbortSignal } = {},
): Promise<{ request: ImageTransformRequest; response: Response }> {
    const request = buildImageTransformRequest(query, operation, options.accept);
    const watermarkImage = options.watermarkImage ?? await resolveWatermarkImage(query);
    const acceptHeader = !request.preserveOriginFormat && options.accept ? options.accept : undefined;
    const response = await fetch(`${IMAGE_TRANSFORM_URL}${request.path}`, {
        method: "POST",
        headers: {
            "Content-Type": contentType,
            "X-SupaCloud-Source-Url": sourceUrl,
            ...(acceptHeader ? { Accept: acceptHeader } : {}),
            ...(options.skipPdfPageCount ? { "X-SupaCloud-Skip-Pdf-Page-Count": "1" } : {}),
            ...(watermarkImage ? { "X-SupaCloud-Watermark-Image": Buffer.from(watermarkImage).toString("base64") } : {}),
        },
        signal: combineAbortSignal(options.signal),
    });
    return { request, response };
}

export async function runImageTransform(
    query: ImageTransformQuery,
    source: ImageTransformSource,
    operation: ImageTransformOperation = "standard",
    signal?: AbortSignal,
): Promise<Response> {
    return (await runImageTransformWithRequest(query, source, operation, { signal })).response;
}

export async function checkImageTransformHealth(): Promise<Response> {
    return await fetch(`${IMAGE_TRANSFORM_URL}/healthcheck`, {
        signal: AbortSignal.timeout(5_000),
    });
}

export async function runPdfMetaTransform(bytes: Uint8Array, signal?: AbortSignal): Promise<Response> {
    return await fetch(`${IMAGE_TRANSFORM_URL}/media/pdf/meta`, {
        method: "POST",
        headers: { "Content-Type": "application/pdf" },
        body: bytes as unknown as BodyInit,
        signal: combineAbortSignal(signal),
    });
}

export async function runPdfMetaFromUrl(sourceUrl: string, signal?: AbortSignal): Promise<Response> {
    return await fetch(`${IMAGE_TRANSFORM_URL}/media/pdf/meta`, {
        method: "POST",
        headers: {
            "Content-Type": "application/pdf",
            "X-SupaCloud-Source-Url": sourceUrl,
        },
        signal: combineAbortSignal(signal),
    });
}

export function parsePdfPagesSpec(raw: string, maxPages = 20): number[] {
    const trimmed = raw.trim();
    if (!trimmed) {
        throw new ImageTransformRequestError("pages query parameter is required");
    }

    const result: number[] = [];
    const seen = new Set<number>();

    for (const rawPart of trimmed.split(",")) {
        const part = rawPart.trim();
        if (!part) {
            throw new ImageTransformRequestError("pages query parameter contains an empty segment");
        }
        const dashIndex = part.indexOf("-");
        if (dashIndex !== -1) {
            const startRaw = part.slice(0, dashIndex).trim();
            const endRaw = part.slice(dashIndex + 1).trim();
            if (!/^\d+$/.test(startRaw) || !/^\d+$/.test(endRaw)) {
                throw new ImageTransformRequestError(`Invalid PDF page range: ${part}`);
            }
            const start = Number(startRaw);
            const end = Number(endRaw);
            if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) {
                throw new ImageTransformRequestError(`Invalid PDF page range: ${part}`);
            }
            for (let page = start; page <= end; page += 1) {
                if (!seen.has(page)) {
                    if (result.length >= maxPages) {
                        throw new ImageTransformRequestError(`At most ${maxPages} PDF pages can be rendered per batch request`);
                    }
                    seen.add(page);
                    result.push(page);
                }
            }
        } else {
            if (!/^\d+$/.test(part)) {
                throw new ImageTransformRequestError(`Invalid PDF page number: ${part}`);
            }
            const page = Number(part);
            if (!Number.isInteger(page) || page < 1) {
                throw new ImageTransformRequestError("PDF page numbers must be >= 1");
            }
            if (!seen.has(page)) {
                if (result.length >= maxPages) {
                    throw new ImageTransformRequestError(`At most ${maxPages} PDF pages can be rendered per batch request`);
                }
                seen.add(page);
                result.push(page);
            }
        }
    }

    if (result.length === 0) {
        throw new ImageTransformRequestError("pages query parameter is empty");
    }
    return result;
}

export async function runPdfPageTransform(
    bytes: Uint8Array,
    page: number,
    dpi: number,
    transformRequest?: ImageTransformRequest,
    accept?: string,
    signal?: AbortSignal,
): Promise<Response> {
    return await fetch(`${IMAGE_TRANSFORM_URL}/media/pdf/page/${page}?dpi=${dpi}`, {
        method: "POST",
        headers: {
            "Content-Type": "application/pdf",
            ...(transformRequest ? { "X-SupaCloud-Transform-Path": transformRequest.path } : {}),
            ...(accept ? { Accept: accept } : {}),
        },
        body: bytes as unknown as BodyInit,
        signal: combineAbortSignal(signal),
    });
}

export async function runPdfPageFromUrl(
    sourceUrl: string,
    page: number,
    dpi: number,
    transformRequest?: ImageTransformRequest,
    accept?: string,
    signal?: AbortSignal,
): Promise<Response> {
    return await fetch(`${IMAGE_TRANSFORM_URL}/media/pdf/page/${page}?dpi=${dpi}`, {
        method: "POST",
        headers: {
            "Content-Type": "application/pdf",
            "X-SupaCloud-Source-Url": sourceUrl,
            ...(transformRequest ? { "X-SupaCloud-Transform-Path": transformRequest.path } : {}),
            ...(accept ? { Accept: accept } : {}),
        },
        signal: combineAbortSignal(signal),
    });
}

export async function runPdfPagesTransform(
    bytes: Uint8Array,
    pagesSpec: string,
    dpi: number,
    transformRequest?: ImageTransformRequest,
    accept?: string,
    signal?: AbortSignal,
): Promise<Response> {
    return await fetch(`${IMAGE_TRANSFORM_URL}/media/pdf/pages?pages=${encodeURIComponent(pagesSpec)}&dpi=${dpi}`, {
        method: "POST",
        headers: {
            "Content-Type": "application/pdf",
            ...(transformRequest ? { "X-SupaCloud-Transform-Path": transformRequest.path } : {}),
            ...(accept ? { Accept: accept } : {}),
        },
        body: bytes as unknown as BodyInit,
        signal: combineAbortSignal(signal),
    });
}

export async function runPdfPagesFromUrl(
    sourceUrl: string,
    pagesSpec: string,
    dpi: number,
    transformRequest?: ImageTransformRequest,
    accept?: string,
    signal?: AbortSignal,
): Promise<Response> {
    return await fetch(`${IMAGE_TRANSFORM_URL}/media/pdf/pages?pages=${encodeURIComponent(pagesSpec)}&dpi=${dpi}`, {
        method: "POST",
        headers: {
            "Content-Type": "application/pdf",
            "X-SupaCloud-Source-Url": sourceUrl,
            ...(transformRequest ? { "X-SupaCloud-Transform-Path": transformRequest.path } : {}),
            ...(accept ? { Accept: accept } : {}),
        },
        signal: combineAbortSignal(signal),
    });
}

export async function runVideoMetaTransform(
    bytes: Uint8Array,
    contentType = "video/mp4",
    signal?: AbortSignal,
): Promise<Response> {
    return await fetch(`${IMAGE_TRANSFORM_URL}/media/video/meta`, {
        method: "POST",
        headers: { "Content-Type": contentType },
        body: bytes as unknown as BodyInit,
        signal: combineAbortSignal(signal),
    });
}

export async function runVideoMetaFromUrl(
    sourceUrl: string,
    signal?: AbortSignal,
): Promise<Response> {
    return await fetch(`${IMAGE_TRANSFORM_URL}/media/video/meta`, {
        method: "POST",
        headers: { "X-SupaCloud-Source-Url": sourceUrl },
        signal: combineAbortSignal(signal),
    });
}

export async function runVideoFrameTransform(
    bytes: Uint8Array,
    contentType: string,
    second: number,
    transformRequest?: ImageTransformRequest,
    accept?: string,
    signal?: AbortSignal,
): Promise<Response> {
    return await fetch(`${IMAGE_TRANSFORM_URL}/media/video/frame?second=${encodeURIComponent(String(second))}`, {
        method: "POST",
        headers: {
            "Content-Type": contentType,
            ...(transformRequest ? { "X-SupaCloud-Transform-Path": transformRequest.path } : {}),
            ...(accept ? { Accept: accept } : {}),
        },
        body: bytes as unknown as BodyInit,
        signal: combineAbortSignal(signal),
    });
}

export async function runVideoFrameFromUrl(
    sourceUrl: string,
    second: number,
    transformRequest?: ImageTransformRequest,
    accept?: string,
    signal?: AbortSignal,
): Promise<Response> {
    return await fetch(`${IMAGE_TRANSFORM_URL}/media/video/frame?second=${encodeURIComponent(String(second))}`, {
        method: "POST",
        headers: {
            "X-SupaCloud-Source-Url": sourceUrl,
            ...(transformRequest ? { "X-SupaCloud-Transform-Path": transformRequest.path } : {}),
            ...(accept ? { Accept: accept } : {}),
        },
        signal: combineAbortSignal(signal),
    });
}

export function parseVideoSecondsSpec(raw: string, maxFrames = 20): number[] {
    const trimmed = raw.trim();
    if (!trimmed) {
        throw new ImageTransformRequestError("seconds query parameter is required");
    }

    const seconds: number[] = [];
    for (const rawPart of trimmed.split(",")) {
        const part = rawPart.trim();
        if (!part) {
            throw new ImageTransformRequestError("seconds query parameter contains an empty segment");
        }
        const value = Number(part);
        if (!Number.isFinite(value) || value < 0) {
            throw new ImageTransformRequestError(`Invalid video timestamp: ${part}`);
        }
        if (seconds.length >= maxFrames) {
            throw new ImageTransformRequestError(`At most ${maxFrames} video frames can be extracted per batch request`);
        }
        seconds.push(value);
    }

    if (seconds.length === 0) {
        throw new ImageTransformRequestError("seconds query parameter is empty");
    }
    return seconds;
}

export async function runVideoFramesTransform(
    bytes: Uint8Array,
    contentType: string,
    secondsSpec: string,
    transformRequest?: ImageTransformRequest,
    accept?: string,
    signal?: AbortSignal,
): Promise<Response> {
    return await fetch(`${IMAGE_TRANSFORM_URL}/media/video/frames?seconds=${encodeURIComponent(secondsSpec)}`, {
        method: "POST",
        headers: {
            "Content-Type": contentType,
            ...(transformRequest ? { "X-SupaCloud-Transform-Path": transformRequest.path } : {}),
            ...(accept ? { Accept: accept } : {}),
        },
        body: bytes as unknown as BodyInit,
        signal: combineAbortSignal(signal),
    });
}

export async function runVideoFramesFromUrl(
    sourceUrl: string,
    secondsSpec: string,
    transformRequest?: ImageTransformRequest,
    accept?: string,
    signal?: AbortSignal,
): Promise<Response> {
    return await fetch(`${IMAGE_TRANSFORM_URL}/media/video/frames?seconds=${encodeURIComponent(secondsSpec)}`, {
        method: "POST",
        headers: {
            "X-SupaCloud-Source-Url": sourceUrl,
            ...(transformRequest ? { "X-SupaCloud-Transform-Path": transformRequest.path } : {}),
            ...(accept ? { Accept: accept } : {}),
        },
        signal: combineAbortSignal(signal),
    });
}

export function imageTransformOutputContentType(
    response: Response,
    request: ImageTransformRequest,
    sourceContentType?: string,
): string | undefined {
    return response.headers.get("Content-Type")
        || outputMimeType(request.outputFormat, sourceContentType);
}
