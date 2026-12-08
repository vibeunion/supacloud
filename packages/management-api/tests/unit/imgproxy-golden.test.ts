import { afterAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { Transformer } from "@napi-rs/image";
import { toRgba } from "../../src/image-service/effects";
import { getImgproxyConfig, resetImgproxyConfigCache } from "../../src/image-service/imgproxy/config";
import { handleImgproxyRequest } from "../../src/image-service/imgproxy/handler";
import { signPath } from "../../src/image-service/imgproxy/signature";

const TEST_KEY = "736563726574";
const TEST_SALT = "68656C6C6F";
const keyBytes = Buffer.from(TEST_KEY, "hex");
const saltBytes = Buffer.from(TEST_SALT, "hex");
const originalEnv = { ...process.env };
const fixtureDirectory = join(import.meta.dir, "..", "fixtures", "imgproxy-golden");

function configure(): void {
    for (const key of Object.keys(process.env)) {
        if (key.startsWith("IMGPROXY_")) delete process.env[key];
    }
    process.env["IMGPROXY_KEY"] = TEST_KEY;
    process.env["IMGPROXY_SALT"] = TEST_SALT;
    process.env["IMGPROXY_LOCAL_FILESYSTEM_ROOT"] = fixtureDirectory;
    resetImgproxyConfigCache();
}

afterAll(() => {
    for (const key of Object.keys(process.env)) {
        if (key.startsWith("IMGPROXY_")) delete process.env[key];
    }
    for (const [key, value] of Object.entries(originalEnv)) {
        if (key.startsWith("IMGPROXY_") && value !== undefined) process.env[key] = value;
    }
    resetImgproxyConfigCache();
});

function signed(path: string): string {
    return `/${signPath(path, keyBytes, saltBytes)}${path}`;
}

async function render(path: string): Promise<Uint8Array> {
    configure();
    const url = new URL(`http://image.local${signed(path)}`);
    const response = await handleImgproxyRequest(new Request(url), url);
    expect(response.status).toBe(200);
    return new Uint8Array(await response.arrayBuffer());
}

function rgba(bytes: Uint8Array) {
    return toRgba(new Transformer(bytes));
}

function psnr(left: ReturnType<typeof rgba>, right: ReturnType<typeof rgba>): number {
    let squared = 0;
    let samples = 0;
    for (let index = 0; index < left.data.length; index += 4) {
        for (let channel = 0; channel < 3; channel += 1) {
            const delta = left.data[index + channel] - right.data[index + channel];
            squared += delta * delta;
            samples += 1;
        }
    }
    if (squared === 0) return Number.POSITIVE_INFINITY;
    return 10 * Math.log10((255 * 255 * samples) / squared);
}

function luminance(image: ReturnType<typeof rgba>): Float64Array {
    const values = new Float64Array(image.width * image.height);
    for (let pixel = 0; pixel < values.length; pixel += 1) {
        const index = pixel * 4;
        values[pixel] = 0.299 * image.data[index]
            + 0.587 * image.data[index + 1]
            + 0.114 * image.data[index + 2];
    }
    return values;
}

function ssim(leftImage: ReturnType<typeof rgba>, rightImage: ReturnType<typeof rgba>): number {
    const left = luminance(leftImage);
    const right = luminance(rightImage);
    const width = leftImage.width;
    const height = leftImage.height;
    const c1 = (0.01 * 255) ** 2;
    const c2 = (0.03 * 255) ** 2;
    const window = 8;
    let total = 0;
    let windows = 0;
    for (let y = 0; y + window <= height; y += window) {
        for (let x = 0; x + window <= width; x += window) {
            let sumLeft = 0;
            let sumRight = 0;
            let sumLeftSquared = 0;
            let sumRightSquared = 0;
            let sumProduct = 0;
            for (let dy = 0; dy < window; dy += 1) {
                for (let dx = 0; dx < window; dx += 1) {
                    const index = (y + dy) * width + x + dx;
                    const a = left[index];
                    const b = right[index];
                    sumLeft += a;
                    sumRight += b;
                    sumLeftSquared += a * a;
                    sumRightSquared += b * b;
                    sumProduct += a * b;
                }
            }
            const count = window * window;
            const meanLeft = sumLeft / count;
            const meanRight = sumRight / count;
            const varianceLeft = sumLeftSquared / count - meanLeft * meanLeft;
            const varianceRight = sumRightSquared / count - meanRight * meanRight;
            const covariance = sumProduct / count - meanLeft * meanRight;
            total += ((2 * meanLeft * meanRight + c1) * (2 * covariance + c2))
                / ((meanLeft * meanLeft + meanRight * meanRight + c1)
                    * (varianceLeft + varianceRight + c2));
            windows += 1;
        }
    }
    return windows === 0 ? 1 : total / windows;
}

type GoldenCase = {
    name: string;
    path: string;
    golden: string;
    minPsnr: number;
    minSsim: number;
};

const CASES: GoldenCase[] = [
    { name: "scale fit", path: "/rs:fit:128:96/plain/local://source.png@png", golden: "scale.png", minPsnr: 28, minSsim: 0.97 },
    { name: "resize fill", path: "/rs:fill:120:120/plain/local://source.png@png", golden: "resize-fill.png", minPsnr: 26, minSsim: 0.95 },
    { name: "crop center", path: "/c:120:90/g:ce/plain/local://source.png@png", golden: "crop.png", minPsnr: 26, minSsim: 0.95 },
    { name: "rotate 90", path: "/rot:90/plain/local://source.png@png", golden: "rotate.png", minPsnr: 45, minSsim: 0.995 },
    { name: "format jpeg", path: "/f:jpeg/q:80/plain/local://source.png", golden: "format-jpeg.jpeg", minPsnr: 22, minSsim: 0.90 },
    { name: "quality webp", path: "/f:webp/q:50/plain/local://source.png", golden: "quality-webp.webp", minPsnr: 22, minSsim: 0.90 },
];

describe("imgproxy golden pixels (v4.0.26)", () => {
    for (const goldenCase of CASES) {
        test(goldenCase.name, async () => {
            const actualBytes = await render(goldenCase.path);
            const goldenBytes = new Uint8Array(await Bun.file(join(fixtureDirectory, goldenCase.golden)).arrayBuffer());
            const actual = rgba(actualBytes);
            const expected = rgba(goldenBytes);
            expect(actual.width).toBe(expected.width);
            expect(actual.height).toBe(expected.height);
            const measuredPsnr = psnr(actual, expected);
            const measuredSsim = ssim(actual, expected);
            expect(measuredPsnr, `PSNR ${measuredPsnr.toFixed(2)} dB`).toBeGreaterThanOrEqual(goldenCase.minPsnr);
            expect(measuredSsim, `SSIM ${measuredSsim.toFixed(4)}`).toBeGreaterThanOrEqual(goldenCase.minSsim);
        });
    }
});
