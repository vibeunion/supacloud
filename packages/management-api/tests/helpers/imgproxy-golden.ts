import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";

export type RgbaImage = {
    data: Uint8ClampedArray;
    width: number;
    height: number;
};

export type PixelDiffMetrics = {
    width: number;
    height: number;
    expectedWidth: number;
    expectedHeight: number;
    mae: number;
    rmse: number;
    maxDiff: number;
    psnr: number;
    ssim: number;
    mismatchedPixels: number;
    mismatchRatio: number;
};

export type RgbaPixel = [number, number, number, number];

export type GoldenBaselineEntry = {
    width: number;
    height: number;
    contentType: string;
    lossless: boolean;
    rgbaSha256?: string;
    meanRgba: RgbaPixel;
    byteLength: number;
};

export type GoldenBaselineManifest = {
    version: 1;
    cases: Record<string, GoldenBaselineEntry>;
};

export function clamp(value: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, value));
}

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n += 1) {
        let c = n;
        for (let k = 0; k < 8; k += 1) {
            c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(bytes: Uint8Array): number {
    let c = 0xffffffff;
    for (let i = 0; i < bytes.length; i += 1) {
        c = CRC_TABLE[(c ^ (bytes[i] ?? 0)) & 0xff]! ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
    const chunk = new Uint8Array(12 + data.length);
    const view = new DataView(chunk.buffer);
    view.setUint32(0, data.length, false);
    for (let i = 0; i < 4; i += 1) {
        chunk[4 + i] = type.charCodeAt(i);
    }
    chunk.set(data, 8);
    const crc = crc32(chunk.subarray(4, 8 + data.length));
    view.setUint32(8 + data.length, crc, false);
    return chunk;
}

export function encodePng(image: RgbaImage): Uint8Array {
    const stride = image.width * 4;
    const raw = new Uint8Array(image.height * (1 + stride));
    for (let y = 0; y < image.height; y += 1) {
        const rowOffset = y * (1 + stride);
        raw[rowOffset] = 0;
        raw.set(image.data.subarray(y * stride, (y + 1) * stride), rowOffset + 1);
    }
    const ihdr = new Uint8Array(13);
    const ihdrView = new DataView(ihdr.buffer);
    ihdrView.setUint32(0, image.width, false);
    ihdrView.setUint32(4, image.height, false);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const ihdrChunk = makePngChunk("IHDR", ihdr);
    const idatChunk = makePngChunk("IDAT", new Uint8Array(deflateSync(raw)));
    const iendChunk = makePngChunk("IEND", new Uint8Array(0));

    const out = new Uint8Array(sig.length + ihdrChunk.length + idatChunk.length + iendChunk.length);
    let offset = 0;
    for (const part of [sig, ihdrChunk, idatChunk, iendChunk]) {
        out.set(part, offset);
        offset += part.length;
    }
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

export function isPngBytes(bytes: Uint8Array): boolean {
    return bytes.byteLength >= 8
        && bytes[0] === 137
        && bytes[1] === 80
        && bytes[2] === 78
        && bytes[3] === 71
        && bytes[4] === 13
        && bytes[5] === 10
        && bytes[6] === 26
        && bytes[7] === 10;
}

export function decodePngToRgba(bytes: Uint8Array): RgbaImage {
    if (!isPngBytes(bytes)) {
        throw new Error("Input is not a valid PNG signature");
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 8;
    let colorType = 6;
    const idatChunks: Uint8Array[] = [];
    let palette: Uint8Array | null = null;
    let trns: Uint8Array | null = null;

    while (offset + 8 <= bytes.byteLength) {
        const length = view.getUint32(offset, false);
        const type = String.fromCharCode(
            bytes[offset + 4] ?? 0,
            bytes[offset + 5] ?? 0,
            bytes[offset + 6] ?? 0,
            bytes[offset + 7] ?? 0,
        );
        const dataStart = offset + 8;
        const dataEnd = dataStart + length;
        const chunkData = bytes.subarray(dataStart, dataEnd);
        if (type === "IHDR") {
            const ihdr = new DataView(chunkData.buffer, chunkData.byteOffset, chunkData.byteLength);
            width = ihdr.getUint32(0, false);
            height = ihdr.getUint32(4, false);
            bitDepth = chunkData[8] ?? 8;
            colorType = chunkData[9] ?? 6;
            const interlace = chunkData[12] ?? 0;
            if (interlace !== 0 || (bitDepth !== 8 && !(colorType === 3 && (bitDepth === 1 || bitDepth === 2 || bitDepth === 4 || bitDepth === 8)))) {
                throw new Error(`Unsupported PNG format: depth=${bitDepth} colorType=${colorType} interlace=${interlace}`);
            }
        } else if (type === "PLTE") {
            palette = chunkData;
        } else if (type === "tRNS") {
            trns = chunkData;
        } else if (type === "IDAT") {
            idatChunks.push(chunkData);
        } else if (type === "IEND") {
            break;
        }
        offset = dataEnd + 4;
    }

    const totalIdat = idatChunks.reduce((acc, c) => acc + c.byteLength, 0);
    const compressed = new Uint8Array(totalIdat);
    let idatOffset = 0;
    for (const chunk of idatChunks) {
        compressed.set(chunk, idatOffset);
        idatOffset += chunk.byteLength;
    }

    const inflated = new Uint8Array(inflateSync(compressed));
    const channels = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 3 ? 1 : colorType === 4 ? 2 : 4;
    const bpp = colorType === 3 ? 1 : channels;
    const scanlineBytes = colorType === 3 && bitDepth < 8
        ? Math.ceil((width * bitDepth) / 8)
        : width * channels;
    const recon = new Uint8Array(height * scanlineBytes);

    for (let y = 0; y < height; y += 1) {
        const srcRowStart = y * (1 + scanlineBytes);
        const filterType = inflated[srcRowStart] ?? 0;
        const dstRowStart = y * scanlineBytes;
        const prevRowStart = (y - 1) * scanlineBytes;

        for (let i = 0; i < scanlineBytes; i += 1) {
            const rawByte = inflated[srcRowStart + 1 + i] ?? 0;
            const a = i >= bpp ? (recon[dstRowStart + i - bpp] ?? 0) : 0;
            const b = y > 0 ? (recon[prevRowStart + i] ?? 0) : 0;
            const c = y > 0 && i >= bpp ? (recon[prevRowStart + i - bpp] ?? 0) : 0;

            let val = rawByte;
            if (filterType === 1) val = rawByte + a;
            else if (filterType === 2) val = rawByte + b;
            else if (filterType === 3) val = rawByte + ((a + b) >> 1);
            else if (filterType === 4) val = rawByte + paethPredictor(a, b, c);
            recon[dstRowStart + i] = val & 0xff;
        }
    }

    const out = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += 1) {
        const rowStart = y * scanlineBytes;
        for (let x = 0; x < width; x += 1) {
            const dst = (y * width + x) * 4;
            if (colorType === 6) {
                const src = rowStart + x * 4;
                out[dst] = recon[src] ?? 0;
                out[dst + 1] = recon[src + 1] ?? 0;
                out[dst + 2] = recon[src + 2] ?? 0;
                out[dst + 3] = recon[src + 3] ?? 255;
            } else if (colorType === 2) {
                const src = rowStart + x * 3;
                out[dst] = recon[src] ?? 0;
                out[dst + 1] = recon[src + 1] ?? 0;
                out[dst + 2] = recon[src + 2] ?? 0;
                out[dst + 3] = 255;
            } else if (colorType === 0) {
                const v = recon[rowStart + x] ?? 0;
                out[dst] = v;
                out[dst + 1] = v;
                out[dst + 2] = v;
                out[dst + 3] = 255;
            } else if (colorType === 4) {
                const src = rowStart + x * 2;
                const v = recon[src] ?? 0;
                out[dst] = v;
                out[dst + 1] = v;
                out[dst + 2] = v;
                out[dst + 3] = recon[src + 1] ?? 255;
            } else if (colorType === 3 && palette) {
                let idx = 0;
                if (bitDepth === 8) {
                    idx = recon[rowStart + x] ?? 0;
                } else {
                    const ppb = 8 / bitDepth;
                    const byteVal = recon[rowStart + Math.floor(x / ppb)] ?? 0;
                    const shift = (ppb - 1 - (x % ppb)) * bitDepth;
                    idx = (byteVal >> shift) & ((1 << bitDepth) - 1);
                }
                const pOff = idx * 3;
                out[dst] = palette[pOff] ?? 0;
                out[dst + 1] = palette[pOff + 1] ?? 0;
                out[dst + 2] = palette[pOff + 2] ?? 0;
                out[dst + 3] = trns && idx < trns.length ? (trns[idx] ?? 255) : 255;
            }
        }
    }

    return { data: out, width, height };
}

export async function decodeToRgbaViaGateway(
    gatewayUrl: string,
    bytes: Uint8Array,
): Promise<RgbaImage> {
    if (isPngBytes(bytes)) {
        return decodePngToRgba(bytes);
    }
    const res = await fetch(`${gatewayUrl}/filters:format(png)/`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: bytes as unknown as BodyInit,
    });
    if (!res.ok) {
        throw new Error(`Gateway PNG transcode failed (${res.status}): ${await res.text()}`);
    }
    return decodePngToRgba(new Uint8Array(await res.arrayBuffer()));
}

export function createGoldenColorCard(width = 64, height = 48): RgbaImage {
    const data = new Uint8ClampedArray(width * height * 4);
    const halfW = Math.floor(width / 2);
    const halfH = Math.floor(height / 2);

    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            let r = 0;
            let g = 0;
            let b = 0;

            if (x < halfW && y < halfH) {
                if (x >= 4 && x < 12 && y >= 4 && y < 12) {
                    r = 180;
                    g = 20;
                    b = 40;
                } else {
                    r = 255;
                }
            } else if (x >= halfW && y < halfH) {
                if (x >= halfW + 4 && x < width - 4 && y >= 6 && y < 18) {
                    const span = Math.max(1, width - 4 - (halfW + 4) - 1);
                    const t = (x - (halfW + 4)) / span;
                    r = Math.round(t * 255);
                    g = Math.round((1 - t) * 255);
                    b = Math.round(Math.sin(t * Math.PI) * 255);
                } else {
                    g = 255;
                }
            } else if (x < halfW && y >= halfH) {
                if (x >= 6 && x < 18 && y >= halfH + 6 && y < halfH + 18) {
                    r = 100;
                    g = 100;
                    b = 100;
                } else {
                    b = 255;
                }
            } else {
                if (x >= halfW + 8 && x < width - 8 && y >= halfH + 6 && y < height - 6) {
                    const black = ((Math.floor(x / 2) + Math.floor(y / 2)) % 2) === 0;
                    const value = black ? 0 : 255;
                    r = value;
                    g = value;
                    b = value;
                } else {
                    r = 255;
                    g = 255;
                }
            }

            const index = (y * width + x) * 4;
            data[index] = r;
            data[index + 1] = g;
            data[index + 2] = b;
            data[index + 3] = 255;
        }
    }

    return { data, width, height };
}

export function createGoldenAlphaCard(width = 32, height = 32): RgbaImage {
    const data = new Uint8ClampedArray(width * height * 4);
    const halfW = Math.floor(width / 2);
    const halfH = Math.floor(height / 2);

    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            let r = 0;
            let g = 0;
            let b = 0;
            let a = 255;

            if (x < halfW) {
                r = 255;
            } else if (y < halfH) {
                b = 255;
                a = 128;
            } else {
                a = 0;
            }

            const index = (y * width + x) * 4;
            data[index] = r;
            data[index + 1] = g;
            data[index + 2] = b;
            data[index + 3] = a;
        }
    }

    return { data, width, height };
}

export function pixelAt(image: RgbaImage, x: number, y: number): RgbaPixel {
    const index = (y * image.width + x) * 4;
    return [
        image.data[index] ?? 0,
        image.data[index + 1] ?? 0,
        image.data[index + 2] ?? 0,
        image.data[index + 3] ?? 0,
    ];
}

export function regionMeanRgba(
    image: RgbaImage,
    x: number,
    y: number,
    width: number,
    height: number,
): RgbaPixel {
    let r = 0;
    let g = 0;
    let b = 0;
    let a = 0;
    let count = 0;

    const endX = Math.min(image.width, x + width);
    const endY = Math.min(image.height, y + height);
    for (let py = Math.max(0, y); py < endY; py += 1) {
        for (let px = Math.max(0, x); px < endX; px += 1) {
            const index = (py * image.width + px) * 4;
            r += image.data[index] ?? 0;
            g += image.data[index + 1] ?? 0;
            b += image.data[index + 2] ?? 0;
            a += image.data[index + 3] ?? 0;
            count += 1;
        }
    }
    if (count === 0) return [0, 0, 0, 0];
    return [
        Math.round(r / count),
        Math.round(g / count),
        Math.round(b / count),
        Math.round(a / count),
    ];
}

export function sha256Rgba(image: RgbaImage): string {
    return createHash("sha256")
        .update(`${image.width}x${image.height}:`)
        .update(image.data)
        .digest("hex");
}

function lumaAt(image: RgbaImage, x: number, y: number): number {
    const index = (y * image.width + x) * 4;
    return 0.299 * (image.data[index] ?? 0)
        + 0.587 * (image.data[index + 1] ?? 0)
        + 0.114 * (image.data[index + 2] ?? 0);
}

function computeSsim(actual: RgbaImage, expected: RgbaImage): number {
    if (actual.width !== expected.width || actual.height !== expected.height) return 0;
    const width = actual.width;
    const height = actual.height;
    const blockSize = Math.min(8, width, height);
    if (blockSize < 2) return 1;

    const c1 = (0.01 * 255) ** 2;
    const c2 = (0.03 * 255) ** 2;
    let sumSsim = 0;
    let blocks = 0;

    for (let by = 0; by + blockSize <= height; by += blockSize) {
        for (let bx = 0; bx + blockSize <= width; bx += blockSize) {
            const count = blockSize * blockSize;
            let meanA = 0;
            let meanE = 0;
            for (let dy = 0; dy < blockSize; dy += 1) {
                for (let dx = 0; dx < blockSize; dx += 1) {
                    meanA += lumaAt(actual, bx + dx, by + dy);
                    meanE += lumaAt(expected, bx + dx, by + dy);
                }
            }
            meanA /= count;
            meanE /= count;

            let varA = 0;
            let varE = 0;
            let cov = 0;
            for (let dy = 0; dy < blockSize; dy += 1) {
                for (let dx = 0; dx < blockSize; dx += 1) {
                    const da = lumaAt(actual, bx + dx, by + dy) - meanA;
                    const de = lumaAt(expected, bx + dx, by + dy) - meanE;
                    varA += da * da;
                    varE += de * de;
                    cov += da * de;
                }
            }
            varA /= count;
            varE /= count;
            cov /= count;

            const numerator = (2 * meanA * meanE + c1) * (2 * cov + c2);
            const denominator = (meanA * meanA + meanE * meanE + c1) * (varA + varE + c2);
            sumSsim += denominator === 0 ? 1 : numerator / denominator;
            blocks += 1;
        }
    }

    return blocks === 0 ? 1 : sumSsim / blocks;
}

export function compareRgba(
    actual: RgbaImage,
    expected: RgbaImage,
    tolerance = 0,
): PixelDiffMetrics {
    if (actual.width !== expected.width || actual.height !== expected.height) {
        return {
            width: actual.width,
            height: actual.height,
            expectedWidth: expected.width,
            expectedHeight: expected.height,
            mae: 255,
            rmse: 255,
            maxDiff: 255,
            psnr: 0,
            ssim: 0,
            mismatchedPixels: Math.max(actual.width * actual.height, expected.width * expected.height),
            mismatchRatio: 1,
        };
    }

    const totalPixels = actual.width * actual.height;
    let absSum = 0;
    let sqSum = 0;
    let maxDiff = 0;
    let mismatchedPixels = 0;

    for (let pixel = 0; pixel < totalPixels; pixel += 1) {
        const offset = pixel * 4;
        let pixelMax = 0;
        for (let ch = 0; ch < 4; ch += 1) {
            const diff = Math.abs((actual.data[offset + ch] ?? 0) - (expected.data[offset + ch] ?? 0));
            absSum += diff;
            sqSum += diff * diff;
            if (diff > pixelMax) pixelMax = diff;
        }
        if (pixelMax > maxDiff) maxDiff = pixelMax;
        if (pixelMax > tolerance) mismatchedPixels += 1;
    }

    const sampleCount = Math.max(1, totalPixels * 4);
    const mae = absSum / sampleCount;
    const mse = sqSum / sampleCount;
    const rmse = Math.sqrt(mse);
    const psnr = mse === 0 ? Infinity : 20 * Math.log10(255 / rmse);

    return {
        width: actual.width,
        height: actual.height,
        expectedWidth: expected.width,
        expectedHeight: expected.height,
        mae,
        rmse,
        maxDiff,
        psnr,
        ssim: computeSsim(actual, expected),
        mismatchedPixels,
        mismatchRatio: mismatchedPixels / Math.max(1, totalPixels),
    };
}

export function refCrop(
    source: RgbaImage,
    x: number,
    y: number,
    width: number,
    height: number,
): RgbaImage {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let py = 0; py < height; py += 1) {
        for (let px = 0; px < width; px += 1) {
            const srcOffset = ((y + py) * source.width + (x + px)) * 4;
            const dstOffset = (py * width + px) * 4;
            data[dstOffset] = source.data[srcOffset] ?? 0;
            data[dstOffset + 1] = source.data[srcOffset + 1] ?? 0;
            data[dstOffset + 2] = source.data[srcOffset + 2] ?? 0;
            data[dstOffset + 3] = source.data[srcOffset + 3] ?? 0;
        }
    }
    return { data, width, height };
}

export function refRotate(source: RgbaImage, degrees: 90 | 180 | 270): RgbaImage {
    const outWidth = degrees === 180 ? source.width : source.height;
    const outHeight = degrees === 180 ? source.height : source.width;
    const data = new Uint8ClampedArray(outWidth * outHeight * 4);

    for (let y = 0; y < source.height; y += 1) {
        for (let x = 0; x < source.width; x += 1) {
            let dstX: number;
            let dstY: number;
            if (degrees === 90) {
                dstX = source.height - 1 - y;
                dstY = x;
            } else if (degrees === 180) {
                dstX = source.width - 1 - x;
                dstY = source.height - 1 - y;
            } else {
                dstX = y;
                dstY = source.width - 1 - x;
            }
            const srcOffset = (y * source.width + x) * 4;
            const dstOffset = (dstY * outWidth + dstX) * 4;
            data[dstOffset] = source.data[srcOffset] ?? 0;
            data[dstOffset + 1] = source.data[srcOffset + 1] ?? 0;
            data[dstOffset + 2] = source.data[srcOffset + 2] ?? 0;
            data[dstOffset + 3] = source.data[srcOffset + 3] ?? 0;
        }
    }

    return { data, width: outWidth, height: outHeight };
}

export function refFlip(source: RgbaImage, horizontal: boolean, vertical: boolean): RgbaImage {
    const data = new Uint8ClampedArray(source.width * source.height * 4);
    for (let y = 0; y < source.height; y += 1) {
        for (let x = 0; x < source.width; x += 1) {
            const dstX = horizontal ? source.width - 1 - x : x;
            const dstY = vertical ? source.height - 1 - y : y;
            const srcOffset = (y * source.width + x) * 4;
            const dstOffset = (dstY * source.width + dstX) * 4;
            data[dstOffset] = source.data[srcOffset] ?? 0;
            data[dstOffset + 1] = source.data[srcOffset + 1] ?? 0;
            data[dstOffset + 2] = source.data[srcOffset + 2] ?? 0;
            data[dstOffset + 3] = source.data[srcOffset + 3] ?? 0;
        }
    }
    return { data, width: source.width, height: source.height };
}

export function refPad(
    source: RgbaImage,
    top: number,
    right: number,
    bottom: number,
    left: number,
    bg: RgbaPixel,
): RgbaImage {
    const width = source.width + left + right;
    const height = source.height + top + bottom;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let i = 0; i < data.length; i += 4) {
        data[i] = bg[0];
        data[i + 1] = bg[1];
        data[i + 2] = bg[2];
        data[i + 3] = bg[3];
    }
    for (let y = 0; y < source.height; y += 1) {
        for (let x = 0; x < source.width; x += 1) {
            const srcOffset = (y * source.width + x) * 4;
            const dstOffset = ((y + top) * width + (x + left)) * 4;
            data[dstOffset] = source.data[srcOffset] ?? 0;
            data[dstOffset + 1] = source.data[srcOffset + 1] ?? 0;
            data[dstOffset + 2] = source.data[srcOffset + 2] ?? 0;
            data[dstOffset + 3] = source.data[srcOffset + 3] ?? 0;
        }
    }
    return { data, width, height };
}

export function refFlatten(source: RgbaImage, bg: [number, number, number]): RgbaImage {
    const data = new Uint8ClampedArray(source.data.length);
    for (let i = 0; i < source.data.length; i += 4) {
        const alpha = (source.data[i + 3] ?? 255) / 255;
        data[i] = Math.round((source.data[i] ?? 0) * alpha + bg[0] * (1 - alpha));
        data[i + 1] = Math.round((source.data[i + 1] ?? 0) * alpha + bg[1] * (1 - alpha));
        data[i + 2] = Math.round((source.data[i + 2] ?? 0) * alpha + bg[2] * (1 - alpha));
        data[i + 3] = 255;
    }
    return { data, width: source.width, height: source.height };
}

export function refBitDepth(source: RgbaImage, bitDepth: number): RgbaImage {
    const bits = clamp(Math.floor(bitDepth), 1, 7);
    const levels = (1 << bits) - 1;
    const data = new Uint8ClampedArray(source.data.length);
    for (let i = 0; i < source.data.length; i += 4) {
        data[i] = clamp(Math.round((Math.round(((source.data[i] ?? 0) / 255) * levels) / levels) * 255), 0, 255);
        data[i + 1] = clamp(Math.round((Math.round(((source.data[i + 1] ?? 0) / 255) * levels) / levels) * 255), 0, 255);
        data[i + 2] = clamp(Math.round((Math.round(((source.data[i + 2] ?? 0) / 255) * levels) / levels) * 255), 0, 255);
        data[i + 3] = source.data[i + 3] ?? 255;
    }
    return { data, width: source.width, height: source.height };
}

export function readGoldenBaseline(filePath: string): GoldenBaselineManifest | undefined {
    if (!existsSync(filePath)) return undefined;
    return JSON.parse(readFileSync(filePath, "utf8")) as GoldenBaselineManifest;
}

export function writeGoldenBaseline(filePath: string, manifest: GoldenBaselineManifest): void {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

export async function fetchReferenceImgproxy(
    referenceBaseUrl: string,
    signedPath: string,
): Promise<{ status: number; contentType: string; bytes: Uint8Array }> {
    const base = referenceBaseUrl.replace(/\/+$/, "");
    const response = await fetch(`${base}${signedPath}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    return {
        status: response.status,
        contentType: response.headers.get("content-type") ?? "",
        bytes,
    };
}
