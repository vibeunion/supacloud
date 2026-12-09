import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
    signImgproxyPath,
    startImageGateway,
    type ImageGatewayHandle,
} from "../helpers/image-gateway";
import {
    compareRgba,
    createGoldenAlphaCard,
    createGoldenColorCard,
    decodeToRgbaViaGateway,
    encodePng,
    fetchReferenceImgproxy,
    pixelAt,
    readGoldenBaseline,
    refBitDepth,
    refCrop,
    refFlatten,
    refFlip,
    refPad,
    refRotate,
    regionMeanRgba,
    sha256Rgba,
    writeGoldenBaseline,
    type GoldenBaselineEntry,
    type GoldenBaselineManifest,
    type RgbaImage,
} from "../helpers/imgproxy-golden";

const TEST_KEY = "736563726574";
const TEST_SALT = "68656C6C6F";
const keyBytes = Buffer.from(TEST_KEY, "hex");
const saltBytes = Buffer.from(TEST_SALT, "hex");

const REPO_ROOT = join(import.meta.dir, "../../../..");
const BASELINE_PATH = join(import.meta.dir, "../fixtures/imgproxy-golden-baseline.json");
const UPDATE_BASELINE = process.env.UPDATE_IMGPROXY_GOLDEN === "1";
const LIVE_REFERENCE_URL = process.env.IMGPROXY_REFERENCE_URL?.trim();

const colorCard = createGoldenColorCard(64, 48);
const colorCardPng = encodePng(colorCard);
const alphaCard = createGoldenAlphaCard(32, 32);
const alphaCardPng = encodePng(alphaCard);

const colorCardDataSrc = toBase64DataUrl(colorCardPng, "image/png", "png");
const alphaCardDataSrc = toBase64DataUrl(alphaCardPng, "image/png", "png");
const photoDataSrc = `${Buffer.from("local:///cabin-cedar.jpg").toString("base64url")}.jpg`;

const recordedBaseline: GoldenBaselineManifest = { version: 1, cases: {} };
let existingBaseline: GoldenBaselineManifest | undefined;
let gateway: ImageGatewayHandle;

function toBase64DataUrl(bytes: Uint8Array, mime: string, ext: string): string {
    const url = `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
    return `${Buffer.from(url).toString("base64url")}.${ext}`;
}

function signedUrl(path: string): string {
    return `/${signImgproxyPath(path, keyBytes, saltBytes)}${path}`;
}

async function runImgproxy(path: string): Promise<{
    status: number;
    contentType: string;
    bytes: Uint8Array;
    rgba: RgbaImage;
}> {
    const response = await fetch(`${gateway.url}${signedUrl(path)}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const contentType = response.headers.get("content-type") ?? "";
    expect(response.status).toBe(200);
    return {
        status: response.status,
        contentType,
        bytes,
        rgba: await decodeToRgbaViaGateway(gateway.url, bytes),
    };
}

async function runThumbor(path: string, inputBytes: Uint8Array): Promise<RgbaImage> {
    const response = await fetch(`${gateway.url}${path}`, {
        method: "POST",
        headers: { "Content-Type": "image/png" },
        body: inputBytes as unknown as BodyInit,
    });
    expect(response.status).toBe(200);
    return await decodeToRgbaViaGateway(gateway.url, new Uint8Array(await response.arrayBuffer()));
}

function assertAgainstBaseline(
    caseId: string,
    result: { contentType: string; bytes: Uint8Array; rgba: RgbaImage },
    lossless: boolean,
): void {
    const entry: GoldenBaselineEntry = {
        width: result.rgba.width,
        height: result.rgba.height,
        contentType: result.contentType,
        lossless,
        ...(lossless ? { rgbaSha256: sha256Rgba(result.rgba) } : {}),
        meanRgba: regionMeanRgba(result.rgba, 0, 0, result.rgba.width, result.rgba.height),
        byteLength: result.bytes.byteLength,
    };

    if (UPDATE_BASELINE) {
        recordedBaseline.cases[caseId] = entry;
        return;
    }

    expect(existingBaseline).toBeDefined();
    const expected = existingBaseline?.cases[caseId];
    expect(expected).toBeDefined();
    if (!expected) return;

    expect(entry.width).toBe(expected.width);
    expect(entry.height).toBe(expected.height);
    expect(entry.contentType).toBe(expected.contentType);
    if (lossless && expected.rgbaSha256) {
        expect(entry.rgbaSha256).toBe(expected.rgbaSha256);
    } else {
        for (let ch = 0; ch < 4; ch += 1) {
            expect(Math.abs((entry.meanRgba[ch] ?? 0) - (expected.meanRgba[ch] ?? 0))).toBeLessThanOrEqual(2);
        }
    }
}

beforeAll(async () => {
    existingBaseline = readGoldenBaseline(BASELINE_PATH);
    gateway = await startImageGateway({
        IMGPROXY_KEY: TEST_KEY,
        IMGPROXY_SALT: TEST_SALT,
        IMGPROXY_LOCAL_FILESYSTEM_ROOT: join(REPO_ROOT, "packages/web-console/static/images"),
    });
});

afterAll(async () => {
    await gateway.stop();
    if (UPDATE_BASELINE) {
        const sortedCases = Object.fromEntries(
            Object.entries(recordedBaseline.cases).sort(([a], [b]) => a.localeCompare(b)),
        );
        writeGoldenBaseline(BASELINE_PATH, { version: 1, cases: sortedCases });
    }
});

describe("imgproxy golden pixel suite", () => {
    describe("1. Resize & extend geometry", () => {
        test("rs:fit:32:32 scales 64x48 proportionally to 32x24 and preserves quadrant colors", async () => {
            const res = await runImgproxy(`/rs:fit:32:32/f:png/${colorCardDataSrc}`);
            expect(res.rgba.width).toBe(32);
            expect(res.rgba.height).toBe(24);
            expect(pixelAt(res.rgba, 12, 2)).toEqual([255, 0, 0, 255]);
            expect(pixelAt(res.rgba, 30, 1)).toEqual([0, 255, 0, 255]);
            expect(pixelAt(res.rgba, 1, 22)).toEqual([0, 0, 255, 255]);
            expect(pixelAt(res.rgba, 30, 22)).toEqual([255, 255, 0, 255]);
            assertAgainstBaseline("resize.fit.32x32", res, true);
        });

        test("rs:fill:32:32/g:ce center-crops 64x48 into exact 32x32", async () => {
            const res = await runImgproxy(`/rs:fill:32:32/g:ce/f:png/${colorCardDataSrc}`);
            expect(res.rgba.width).toBe(32);
            expect(res.rgba.height).toBe(32);
            expect(pixelAt(res.rgba, 14, 1)).toEqual([255, 0, 0, 255]);
            expect(pixelAt(res.rgba, 30, 1)).toEqual([0, 255, 0, 255]);
            expect(pixelAt(res.rgba, 14, 30)).toEqual([0, 0, 255, 255]);
            expect(pixelAt(res.rgba, 30, 31)).toEqual([255, 255, 0, 255]);
            assertAgainstBaseline("resize.fill.32x32.ce", res, true);
        });

        test("rs:force:32:48 stretches non-proportionally to 32x48", async () => {
            const res = await runImgproxy(`/rs:force:32:48/f:png/${colorCardDataSrc}`);
            expect(res.rgba.width).toBe(32);
            expect(res.rgba.height).toBe(48);
            expect(pixelAt(res.rgba, 12, 4)).toEqual([255, 0, 0, 255]);
            expect(pixelAt(res.rgba, 30, 44)).toEqual([255, 255, 0, 255]);
            assertAgainstBaseline("resize.force.32x48", res, true);
        });

        test("rs:auto picks fill on same orientation and fit on opposite orientation", async () => {
            const same = await runImgproxy(`/rs:auto:32:24/f:png/${colorCardDataSrc}`);
            expect(same.rgba.width).toBe(32);
            expect(same.rgba.height).toBe(24);
            assertAgainstBaseline("resize.auto.same_orientation", same, true);

            const opposite = await runImgproxy(`/rs:auto:24:48/f:png/${colorCardDataSrc}`);
            expect(opposite.rgba.width).toBe(24);
            expect(opposite.rgba.height).toBe(18);
            assertAgainstBaseline("resize.auto.opposite_orientation", opposite, true);
        });

        test("enlarge=0 refuses upscaling (exact identity) while enlarge=1 upscales with dpr", async () => {
            const noEnlarge = await runImgproxy(`/rs:fit:128:96:0/f:png/${colorCardDataSrc}`);
            const diff = compareRgba(noEnlarge.rgba, colorCard);
            expect(diff.maxDiff).toBe(0);
            expect(diff.psnr).toBe(Infinity);
            assertAgainstBaseline("resize.fit.no_enlarge", noEnlarge, true);

            const enlarged = await runImgproxy(`/rs:fit:128:96:1/f:png/${colorCardDataSrc}`);
            expect(enlarged.rgba.width).toBe(128);
            expect(enlarged.rgba.height).toBe(96);
            assertAgainstBaseline("resize.fit.enlarge", enlarged, true);

            const dpr = await runImgproxy(`/rs:fit:32:24/dpr:2/f:png/${colorCardDataSrc}`);
            const dprDiff = compareRgba(dpr.rgba, colorCard);
            expect(dprDiff.maxDiff).toBe(0);
            assertAgainstBaseline("resize.fit.dpr2", dpr, true);
        });

        test("rs:fit:32:32/ex:1/bg:000000 adds exact 4px black letterbox bars top and bottom", async () => {
            const res = await runImgproxy(`/rs:fit:32:32/ex:1/bg:000000/f:png/${colorCardDataSrc}`);
            expect(res.rgba.width).toBe(32);
            expect(res.rgba.height).toBe(32);
            expect(regionMeanRgba(res.rgba, 0, 0, 32, 4)).toEqual([0, 0, 0, 255]);
            expect(regionMeanRgba(res.rgba, 0, 28, 32, 4)).toEqual([0, 0, 0, 255]);
            expect(pixelAt(res.rgba, 12, 6)).toEqual([255, 0, 0, 255]);
            assertAgainstBaseline("resize.fit.extend.bg_black", res, true);
        });

        test("resizing algorithms nearest, linear, cubic, lanczos3 preserve expected dimensions and color regions", async () => {
            for (const algo of ["nearest", "linear", "cubic", "lanczos3"] as const) {
                const res = await runImgproxy(`/rs:fit:32:24/ra:${algo}/f:png/${colorCardDataSrc}`);
                expect(res.rgba.width).toBe(32);
                expect(res.rgba.height).toBe(24);
                expect(pixelAt(res.rgba, 12, 2)).toEqual([255, 0, 0, 255]);
                expect(pixelAt(res.rgba, 30, 1)).toEqual([0, 255, 0, 255]);
                assertAgainstBaseline(`resize.algo.${algo}`, res, true);
            }
        });
    });

    describe("2. Crop & Gravity (pixel-exact against reference)", () => {
        const cropCases: Array<{
            id: string;
            path: string;
            x: number;
            y: number;
            w: number;
            h: number;
        }> = [
            { id: "crop.nowe", path: `/c:32:24:nowe/f:png/${colorCardDataSrc}`, x: 0, y: 0, w: 32, h: 24 },
            { id: "crop.noea", path: `/c:32:24:noea/f:png/${colorCardDataSrc}`, x: 32, y: 0, w: 32, h: 24 },
            { id: "crop.sowe", path: `/c:32:24:sowe/f:png/${colorCardDataSrc}`, x: 0, y: 24, w: 32, h: 24 },
            { id: "crop.soea", path: `/c:32:24:soea/f:png/${colorCardDataSrc}`, x: 32, y: 24, w: 32, h: 24 },
            { id: "crop.ce", path: `/c:32:24:ce/f:png/${colorCardDataSrc}`, x: 16, y: 12, w: 32, h: 24 },
            { id: "crop.no", path: `/c:32:24:no/f:png/${colorCardDataSrc}`, x: 16, y: 0, w: 32, h: 24 },
            { id: "crop.so", path: `/c:32:24:so/f:png/${colorCardDataSrc}`, x: 16, y: 24, w: 32, h: 24 },
            { id: "crop.we", path: `/c:32:24:we/f:png/${colorCardDataSrc}`, x: 0, y: 12, w: 32, h: 24 },
            { id: "crop.ea", path: `/c:32:24:ea/f:png/${colorCardDataSrc}`, x: 32, y: 12, w: 32, h: 24 },
            { id: "crop.fp_025_025", path: `/c:32:24:fp:0.25:0.25/f:png/${colorCardDataSrc}`, x: 0, y: 0, w: 32, h: 24 },
            { id: "fill.gravity.we", path: `/rs:fill:32:48/g:we/f:png/${colorCardDataSrc}`, x: 0, y: 0, w: 32, h: 48 },
            { id: "fill.gravity.ea", path: `/rs:fill:32:48/g:ea/f:png/${colorCardDataSrc}`, x: 32, y: 0, w: 32, h: 48 },
        ];

        for (const item of cropCases) {
            test(`${item.id} matches exact reference crop (maxDiff = 0)`, async () => {
                const res = await runImgproxy(item.path);
                const expected = refCrop(colorCard, item.x, item.y, item.w, item.h);
                const diff = compareRgba(res.rgba, expected);
                expect(diff.width).toBe(item.w);
                expect(diff.height).toBe(item.h);
                expect(diff.maxDiff).toBe(0);
                expect(diff.psnr).toBe(Infinity);
                assertAgainstBaseline(item.id, res, true);
            });
        }
    });

    describe("3. Rotate, Flip & Padding (pixel-exact against reference)", () => {
        test("rot:90, rot:180, rot:270 match reference rotation (maxDiff = 0)", async () => {
            for (const deg of [90, 180, 270] as const) {
                const res = await runImgproxy(`/rot:${deg}/f:png/${colorCardDataSrc}`);
                const expected = refRotate(colorCard, deg);
                const diff = compareRgba(res.rgba, expected);
                expect(diff.maxDiff).toBe(0);
                expect(diff.psnr).toBe(Infinity);
                assertAgainstBaseline(`rotate.${deg}`, res, true);
            }
        });

        test("fl:1:0, fl:0:1, fl:1:1 match reference flips (maxDiff = 0)", async () => {
            const cases: Array<{ id: string; arg: string; h: boolean; v: boolean }> = [
                { id: "flip.h", arg: "fl:1:0", h: true, v: false },
                { id: "flip.v", arg: "fl:0:1", h: false, v: true },
                { id: "flip.hv", arg: "fl:1:1", h: true, v: true },
            ];
            for (const item of cases) {
                const res = await runImgproxy(`/${item.arg}/f:png/${colorCardDataSrc}`);
                const expected = refFlip(colorCard, item.h, item.v);
                const diff = compareRgba(res.rgba, expected);
                expect(diff.maxDiff).toBe(0);
                expect(diff.psnr).toBe(Infinity);
                assertAgainstBaseline(item.id, res, true);
            }
        });

        test("pd:4:6:8:2/bg:112233 matches reference padding (maxDiff = 0)", async () => {
            const res = await runImgproxy(`/pd:4:6:8:2/bg:112233/f:png/${colorCardDataSrc}`);
            const expected = refPad(colorCard, 4, 6, 8, 2, [0x11, 0x22, 0x33, 255]);
            const diff = compareRgba(res.rgba, expected);
            expect(diff.maxDiff).toBe(0);
            expect(diff.psnr).toBe(Infinity);
            assertAgainstBaseline("pad.4_6_8_2", res, true);
        });
    });

    describe("4. Format conversion & alpha flattening", () => {
        test("lossless formats PNG, BMP, TIFF preserve exact pixels (maxDiff = 0)", async () => {
            for (const fmt of ["png", "bmp", "tiff"] as const) {
                const res = await runImgproxy(`/f:${fmt}/${colorCardDataSrc}`);
                expect(res.contentType).toBe(`image/${fmt}`);
                const diff = compareRgba(res.rgba, colorCard);
                expect(diff.maxDiff).toBe(0);
                expect(diff.psnr).toBe(Infinity);
                assertAgainstBaseline(`format.${fmt}`, res, true);
            }
        });

        test("lossy formats JPEG, WebP, AVIF and quantized GIF maintain high fidelity", async () => {
            const jpeg = await runImgproxy(`/f:jpeg/q:95/${colorCardDataSrc}`);
            expect(jpeg.contentType).toBe("image/jpeg");
            const jpegDiff = compareRgba(jpeg.rgba, colorCard);
            expect(jpegDiff.psnr).toBeGreaterThanOrEqual(24);
            expect(jpegDiff.ssim).toBeGreaterThanOrEqual(0.85);
            assertAgainstBaseline("format.jpeg.q95", jpeg, false);

            const webp = await runImgproxy(`/f:webp/q:90/${colorCardDataSrc}`);
            expect(webp.contentType).toBe("image/webp");
            const webpDiff = compareRgba(webp.rgba, colorCard);
            expect(webpDiff.psnr).toBeGreaterThanOrEqual(23);
            expect(webpDiff.ssim).toBeGreaterThanOrEqual(0.85);
            assertAgainstBaseline("format.webp.q90", webp, false);

            const avif = await runImgproxy(`/f:avif/q:85/${colorCardDataSrc}`);
            expect(avif.contentType).toBe("image/avif");
            const avifDiff = compareRgba(avif.rgba, colorCard);
            expect(avifDiff.psnr).toBeGreaterThanOrEqual(24);
            expect(avifDiff.ssim).toBeGreaterThanOrEqual(0.85);
            assertAgainstBaseline("format.avif.q85", avif, false);

            const gif = await runImgproxy(`/f:gif/${colorCardDataSrc}`);
            expect(gif.contentType).toBe("image/gif");
            const gifDiff = compareRgba(gif.rgba, colorCard);
            expect(gifDiff.psnr).toBeGreaterThanOrEqual(25);
            expect(gifDiff.ssim).toBeGreaterThanOrEqual(0.88);
            assertAgainstBaseline("format.gif", gif, false);
        });

        test("alpha channel survives PNG and flattens cleanly against bg:ffffff for BMP/JPEG", async () => {
            const png = await runImgproxy(`/f:png/${alphaCardDataSrc}`);
            expect(compareRgba(png.rgba, alphaCard).maxDiff).toBe(0);
            assertAgainstBaseline("alpha.png", png, true);

            const bmp = await runImgproxy(`/f:bmp/bg:ffffff/${alphaCardDataSrc}`);
            const expectedFlattened = refFlatten(alphaCard, [255, 255, 255]);
            const bmpDiff = compareRgba(bmp.rgba, expectedFlattened);
            expect(bmpDiff.maxDiff).toBeLessThanOrEqual(1);
            assertAgainstBaseline("alpha.bmp.flatten_white", bmp, true);

            const jpeg = await runImgproxy(`/f:jpeg/q:95/bg:ffffff/${alphaCardDataSrc}`);
            expect(regionMeanRgba(jpeg.rgba, 20, 20, 8, 8)[0]).toBeGreaterThanOrEqual(250);
            expect(regionMeanRgba(jpeg.rgba, 20, 4, 8, 8)[0]).toBeGreaterThanOrEqual(120);
            assertAgainstBaseline("alpha.jpeg.flatten_white", jpeg, false);
        });
    });

    describe("5. Quality scaling & color/bitdepth pixel precision", () => {
        test("photographic JPEG and WebP scale monotonically across q:95, q:60, q:20", async () => {
            const ref = await runImgproxy(`/rs:fit:320:480/f:png/${photoDataSrc}`);

            const j95 = await runImgproxy(`/rs:fit:320:480/f:jpeg/q:95/${photoDataSrc}`);
            const j60 = await runImgproxy(`/rs:fit:320:480/f:jpeg/q:60/${photoDataSrc}`);
            const j20 = await runImgproxy(`/rs:fit:320:480/f:jpeg/q:20/${photoDataSrc}`);

            expect(j95.bytes.byteLength).toBeGreaterThan(j60.bytes.byteLength);
            expect(j60.bytes.byteLength).toBeGreaterThan(j20.bytes.byteLength);
            expect(compareRgba(j95.rgba, ref.rgba).psnr).toBeGreaterThan(compareRgba(j60.rgba, ref.rgba).psnr);
            expect(compareRgba(j60.rgba, ref.rgba).psnr).toBeGreaterThan(compareRgba(j20.rgba, ref.rgba).psnr);
            expect(compareRgba(j95.rgba, ref.rgba).ssim).toBeGreaterThan(0.95);
            assertAgainstBaseline("photo.jpeg.q95", j95, false);
            assertAgainstBaseline("photo.jpeg.q20", j20, false);

            const w95 = await runImgproxy(`/rs:fit:320:480/f:webp/q:95/${photoDataSrc}`);
            const w60 = await runImgproxy(`/rs:fit:320:480/f:webp/q:60/${photoDataSrc}`);
            const w20 = await runImgproxy(`/rs:fit:320:480/f:webp/q:20/${photoDataSrc}`);

            expect(w95.bytes.byteLength).toBeGreaterThan(w60.bytes.byteLength);
            expect(w60.bytes.byteLength).toBeGreaterThan(w20.bytes.byteLength);
            expect(compareRgba(w95.rgba, ref.rgba).psnr).toBeGreaterThan(compareRgba(w60.rgba, ref.rgba).psnr);
            expect(compareRgba(w60.rgba, ref.rgba).psnr).toBeGreaterThan(compareRgba(w20.rgba, ref.rgba).psnr);
            assertAgainstBaseline("photo.webp.q95", w95, false);

            const bounded = await runImgproxy(`/rs:fit:320:480/f:jpeg/q:95/mb:12000/${photoDataSrc}`);
            expect(bounded.bytes.byteLength).toBeLessThanOrEqual(12000);
        }, 30_000);

        test("hue rotation transforms pure red->green (120), red->blue (240), and round-trips 360 exactly", async () => {
            const h120 = await runImgproxy(`/hue:120/f:png/${colorCardDataSrc}`);
            expect(pixelAt(h120.rgba, 20, 4)).toEqual([0, 255, 0, 255]);
            expect(pixelAt(h120.rgba, 40, 4)).toEqual([0, 0, 255, 255]);
            expect(pixelAt(h120.rgba, 2, 30)).toEqual([255, 0, 0, 255]);
            expect(pixelAt(h120.rgba, 10, 34)).toEqual([100, 100, 100, 255]);
            assertAgainstBaseline("filter.hue.120", h120, true);

            const h240 = await runImgproxy(`/hue:240/f:png/${colorCardDataSrc}`);
            expect(pixelAt(h240.rgba, 20, 4)).toEqual([0, 0, 255, 255]);
            assertAgainstBaseline("filter.hue.240", h240, true);

            const h360 = await runImgproxy(`/hue:360/f:png/${colorCardDataSrc}`);
            expect(compareRgba(h360.rgba, colorCard).maxDiff).toBe(0);

            const engineHue = await runThumbor("/filters:format(png):hue(120)/", colorCardPng);
            expect(compareRgba(engineHue, h120.rgba).maxDiff).toBe(0);
        });

        test("modulate applies brightness, saturation and hue rotation consistently", async () => {
            const desaturated = await runImgproxy(`/modulate:1:0:0/f:png/${colorCardDataSrc}`);
            const redGray = pixelAt(desaturated.rgba, 20, 4);
            expect(redGray[0]).toBe(redGray[1]);
            expect(redGray[1]).toBe(redGray[2]);
            expect(redGray[0]).toBe(76);
            assertAgainstBaseline("filter.modulate.desaturate", desaturated, true);

            const darkened = await runImgproxy(`/modulate:0:1:0/f:png/${colorCardDataSrc}`);
            expect(pixelAt(darkened.rgba, 20, 4)).toEqual([0, 0, 0, 255]);
            assertAgainstBaseline("filter.modulate.blackout", darkened, true);

            const modulated = await runImgproxy(`/modulate:1.2:0.5:120/f:png/${colorCardDataSrc}`);
            const engineModulated = await runThumbor("/filters:format(png):modulate(1.2,0.5,120)/", colorCardPng);
            expect(compareRgba(engineModulated, modulated.rgba).maxDiff).toBe(0);
            assertAgainstBaseline("filter.modulate.combo", modulated, true);
        });

        test("bitdepth reduces channel levels accurately and stays effective after blur", async () => {
            const bd1 = await runImgproxy(`/bitdepth:1/f:png/${colorCardDataSrc}`);
            expect(compareRgba(bd1.rgba, refBitDepth(colorCard, 1)).maxDiff).toBe(0);
            expect(pixelAt(bd1.rgba, 10, 34)).toEqual([0, 0, 0, 255]);
            expect(pixelAt(bd1.rgba, 20, 4)).toEqual([255, 0, 0, 255]);
            assertAgainstBaseline("filter.bitdepth.1", bd1, true);

            const bd4 = await runImgproxy(`/bitdepth:4/f:png/${colorCardDataSrc}`);
            expect(compareRgba(bd4.rgba, refBitDepth(colorCard, 4)).maxDiff).toBe(0);
            assertAgainstBaseline("filter.bitdepth.4", bd4, true);

            const bd8 = await runImgproxy(`/bitdepth:8/f:png/${colorCardDataSrc}`);
            expect(compareRgba(bd8.rgba, colorCard).maxDiff).toBe(0);

            const blurThenBd1 = await runImgproxy(`/bl:2/bitdepth:1/f:png/${colorCardDataSrc}`);
            for (let i = 0; i < blurThenBd1.rgba.data.length; i += 4) {
                expect([0, 255]).toContain(blurThenBd1.rgba.data[i]!);
                expect([0, 255]).toContain(blurThenBd1.rgba.data[i + 1]!);
                expect([0, 255]).toContain(blurThenBd1.rgba.data[i + 2]!);
            }
            assertAgainstBaseline("filter.blur_then_bitdepth_1", blurThenBd1, true);
        });
    });

    describe("6. Live upstream imgproxy differential comparison (optional)", () => {
        const liveCases = [
            { name: "fit 32x32 png", path: `/rs:fit:32:32/f:png/${colorCardDataSrc}`, minPsnr: 28, minSsim: 0.92 },
            { name: "fill 32x32 ce png", path: `/rs:fill:32:32/g:ce/f:png/${colorCardDataSrc}`, minPsnr: 28, minSsim: 0.92 },
            { name: "crop 32x24 nowe png", path: `/c:32:24:nowe/f:png/${colorCardDataSrc}`, minPsnr: 50, minSsim: 0.999 },
            { name: "rotate 90 png", path: `/rot:90/f:png/${colorCardDataSrc}`, minPsnr: 50, minSsim: 0.999 },
            { name: "flip horizontal png", path: `/fl:1:0/f:png/${colorCardDataSrc}`, minPsnr: 50, minSsim: 0.999 },
            { name: "jpeg q85", path: `/rs:fit:320:480/f:jpeg/q:85/${photoDataSrc}`, minPsnr: 28, minSsim: 0.90 },
            { name: "webp q85", path: `/rs:fit:320:480/f:webp/q:85/${photoDataSrc}`, minPsnr: 28, minSsim: 0.90 },
        ];

        test.skipIf(!LIVE_REFERENCE_URL)("matches live imgproxy reference pixels across core transforms", async () => {
            if (!LIVE_REFERENCE_URL) return;
            for (const item of liveCases) {
                const local = await runImgproxy(item.path);
                const upstream = await fetchReferenceImgproxy(LIVE_REFERENCE_URL, signedUrl(item.path));
                expect(upstream.status).toBe(200);
                const upstreamRgba = await decodeToRgbaViaGateway(gateway.url, upstream.bytes);
                const diff = compareRgba(local.rgba, upstreamRgba);
                expect(diff.width).toBe(diff.expectedWidth);
                expect(diff.height).toBe(diff.expectedHeight);
                expect(diff.psnr).toBeGreaterThanOrEqual(item.minPsnr);
                expect(diff.ssim).toBeGreaterThanOrEqual(item.minSsim);
            }
        });
    });
});
