import type { ImgproxyConfig } from "./imgproxy/config";

const MAX_MEDIA_OUTPUT_BYTES = 64 * 1024 * 1024;

export class MediaDependencyError extends Error {
    readonly status = 422;

    constructor(message: string) {
        super(message);
        this.name = "MediaDependencyError";
    }
}

export type MediaKind = "pdf" | "video" | undefined;

const VIDEO_EXTENSIONS = new Set([
    "3g2", "3gp", "avi", "flv", "m2ts", "m4v", "mkv", "mov", "mp4", "mpeg",
    "mpg", "mts", "ogv", "qt", "ts", "vob", "webm", "wmv",
]);

const VIDEO_MIME_TYPES: Record<string, string> = {
    "3g2": "video/3gpp2",
    "3gp": "video/3gpp",
    avi: "video/x-msvideo",
    flv: "video/x-flv",
    m2ts: "video/mp2t",
    m4v: "video/mp4",
    mkv: "video/x-matroska",
    mov: "video/quicktime",
    mp4: "video/mp4",
    mpeg: "video/mpeg",
    mpg: "video/mpeg",
    mts: "video/mp2t",
    ogv: "video/ogg",
    qt: "video/quicktime",
    ts: "video/mp2t",
    vob: "video/mpeg",
    webm: "video/webm",
    wmv: "video/x-ms-wmv",
};

export function videoMimeType(extension?: string, contentType?: string, bytes?: Uint8Array): string {
    const normalizedContentType = contentType?.split(";")[0]?.trim().toLowerCase();
    if (normalizedContentType?.startsWith("video/")) return normalizedContentType;
    const normalizedExtension = extension?.toLowerCase().replace(/^\./, "");
    if (normalizedExtension && VIDEO_MIME_TYPES[normalizedExtension]) {
        return VIDEO_MIME_TYPES[normalizedExtension];
    }
    if (bytes) {
        if (asciiAt(bytes, 4, "ftyp") && !ISO_IMAGE_BRANDS.has(isoBrand(bytes))) {
            return isoBrand(bytes) === "qt  " ? "video/quicktime" : "video/mp4";
        }
        if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
            return "video/x-matroska";
        }
        if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "AVI ")) return "video/x-msvideo";
        if (asciiAt(bytes, 0, "FLV")) return "video/x-flv";
        if (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01
            && (bytes[3] === 0xba || bytes[3] === 0xb3)) {
            return "video/mpeg";
        }
    }
    return "application/octet-stream";
}

function asciiAt(bytes: Uint8Array, offset: number, value: string): boolean {
    if (bytes.byteLength < offset + value.length) return false;
    for (let index = 0; index < value.length; index += 1) {
        if (bytes[offset + index] !== value.charCodeAt(index)) return false;
    }
    return true;
}

const ISO_IMAGE_BRANDS = new Set([
    "avif", "avis", "heic", "heix", "hevc", "hevx", "heim", "heis", "mif1", "msf1", "miaf",
]);

function isoBrand(bytes: Uint8Array): string {
    return bytes.byteLength >= 12 ? String.fromCharCode(...bytes.slice(8, 12)) : "";
}

function looksLikeVideo(bytes: Uint8Array): boolean {
    // ISO BMFF (MP4/MOV/M4V) and QuickTime. AVIF/HEIC share the `ftyp` box,
    // so inspect the brand before classifying the source as video.
    if (asciiAt(bytes, 4, "ftyp")) {
        return !ISO_IMAGE_BRANDS.has(isoBrand(bytes));
    }
    if (asciiAt(bytes, 4, "moov") || asciiAt(bytes, 4, "mdat")) {
        return true;
    }
    // Matroska / WebM.
    if (bytes.byteLength >= 4
        && bytes[0] === 0x1a
        && bytes[1] === 0x45
        && bytes[2] === 0xdf
        && bytes[3] === 0xa3) {
        return true;
    }
    if (asciiAt(bytes, 0, "RIFF") && asciiAt(bytes, 8, "AVI ")) return true;
    if (asciiAt(bytes, 0, "FLV")) return true;
    if (bytes.byteLength >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01
        && (bytes[3] === 0xba || bytes[3] === 0xb3)) {
        return true;
    }
    return false;
}

export function detectMediaKind(
    bytes: Uint8Array,
    extension?: string,
    contentType?: string,
): MediaKind {
    const normalizedExtension = extension?.toLowerCase().replace(/^\./, "");
    const normalizedContentType = contentType?.split(";")[0]?.trim().toLowerCase();
    if (normalizedExtension === "pdf" || normalizedContentType === "application/pdf") {
        return "pdf";
    }
    if (bytes.byteLength >= 5
        && bytes[0] === 0x25
        && bytes[1] === 0x50
        && bytes[2] === 0x44
        && bytes[3] === 0x46
        && bytes[4] === 0x2d) {
        return "pdf";
    }
    if (normalizedContentType?.startsWith("video/")
        || (normalizedExtension !== undefined && VIDEO_EXTENSIONS.has(normalizedExtension))
        || looksLikeVideo(bytes)) {
        return "video";
    }
    return undefined;
}

/**
 * Extract one video frame as PNG. This is the cover/thumbnail path used by
 * ordinary HTTP/CDN consumers; it intentionally does not expose ffmpeg flags
 * or arbitrary transcoding.
 */
export async function renderVideoFrame(
    input: Uint8Array,
    config: ImgproxyConfig,
    timestampSeconds = 0,
): Promise<Uint8Array> {
    const timestamp = Number.isFinite(timestampSeconds) && timestampSeconds > 0
        ? Math.min(timestampSeconds, 86_400)
        : 0;
    const args = ["-hide_banner", "-loglevel", "error", "-i", "pipe:0"];
    if (timestamp > 0) {
        args.push("-ss", timestamp.toFixed(3));
    }
    args.push("-frames:v", "1", "-an", "-f", "image2pipe", "-vcodec", "png", "pipe:1");
    return runMediaCommand(
        config.ffmpegPath,
        args,
        input,
        config.mediaProcessTimeoutMs,
        "Video frame extraction requires ffmpeg",
    );
}

export async function inspectVideo(
    input: Uint8Array,
    config: ImgproxyConfig,
): Promise<{ width?: number; height?: number; duration?: number }> {
    const output = await runMediaCommand(
        config.ffprobePath,
        [
            "-v", "error",
            "-select_streams", "v:0",
            "-show_entries", "stream=width,height:format=duration",
            "-of", "json",
            "-",
        ],
        input,
        config.mediaProcessTimeoutMs,
        "Video metadata requires ffprobe",
    );
    let parsed: unknown;
    try {
        parsed = JSON.parse(new TextDecoder().decode(output));
    } catch {
        throw new MediaDependencyError("Video metadata was not valid JSON");
    }
    const document = parsed as {
        streams?: Array<{ width?: number; height?: number }>;
        format?: { duration?: string };
    };
    const stream = document.streams?.[0];
    const width = Number(stream?.width);
    const height = Number(stream?.height);
    const duration = Number(document.format?.duration);
    return {
        width: Number.isFinite(width) && width > 0 ? width : undefined,
        height: Number.isFinite(height) && height > 0 ? height : undefined,
        duration: Number.isFinite(duration) && duration >= 0 ? duration : undefined,
    };
}

export async function renderPdfPage(
    input: Uint8Array,
    page: number,
    config: ImgproxyConfig,
    dpi = 150,
): Promise<Uint8Array> {
    const safePage = Number.isInteger(page) && page > 0 ? page : 1;
    const safeDpi = Number.isInteger(dpi) && dpi >= 36 && dpi <= 600 ? dpi : 150;
    return runMediaCommand(
        config.pdfRendererPath,
        ["-png", "-singlefile", "-f", String(safePage), "-l", String(safePage), "-r", String(safeDpi), "-", "-"],
        input,
        config.mediaProcessTimeoutMs,
        "PDF rendering requires pdftocairo",
    );
}

export async function inspectPdf(
    input: Uint8Array,
    config: ImgproxyConfig,
): Promise<{ pages: number }> {
    const output = await runMediaCommand(
        config.pdfInfoPath,
        ["-"],
        input,
        config.mediaProcessTimeoutMs,
        "PDF metadata requires pdfinfo",
    );
    const text = new TextDecoder().decode(output);
    const match = text.match(/^\s*Pages:\s*(\d+)\s*$/im);
    const pages = match ? Number(match[1]) : NaN;
    if (!Number.isSafeInteger(pages) || pages < 1) {
        throw new MediaDependencyError("PDF metadata did not include a valid page count");
    }
    return { pages };
}

async function runMediaCommand(
    executable: string,
    args: string[],
    input: Uint8Array,
    timeoutMs: number,
    unavailableMessage: string,
): Promise<Uint8Array> {
    let process: ReturnType<typeof Bun.spawn>;
    try {
        process = Bun.spawn([executable, ...args], {
            stdin: "pipe",
            stdout: "pipe",
            stderr: "pipe",
        });
    } catch {
        throw new MediaDependencyError(unavailableMessage);
    }

    const stdin = process.stdin;
    const stdout = process.stdout;
    const stderr = process.stderr;
    if (!stdin || typeof stdin === "number"
        || !stdout || typeof stdout === "number"
        || !stderr || typeof stderr === "number") {
        process.kill();
        throw new MediaDependencyError(unavailableMessage);
    }

    const timeout = setTimeout(() => process.kill(), Math.max(1_000, timeoutMs));
    try {
        stdin.write(input);
        stdin.end();
        const [exitCode, output, errorOutput] = await Promise.all([
            process.exited,
            new Response(stdout).arrayBuffer(),
            new Response(stderr).text().catch(() => ""),
        ]);
        if (exitCode !== 0) {
            const detail = errorOutput.trim().replace(/\s+/g, " ").slice(0, 240);
            throw new MediaDependencyError(detail || unavailableMessage);
        }
        const bytes = new Uint8Array(output);
        if (bytes.byteLength === 0) {
            throw new MediaDependencyError(unavailableMessage);
        }
        if (bytes.byteLength > MAX_MEDIA_OUTPUT_BYTES) {
            throw new MediaDependencyError("Rendered media output exceeds the image payload limit");
        }
        return bytes;
    } catch (error) {
        if (error instanceof MediaDependencyError) throw error;
        throw new MediaDependencyError(unavailableMessage);
    } finally {
        clearTimeout(timeout);
        try {
            stdin.end();
        } catch {
            // The child may have exited before stdin was closed.
        }
    }
}
