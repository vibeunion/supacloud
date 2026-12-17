import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
    signImgproxyPath,
    startImageGateway,
    type ImageGatewayHandle,
} from "../helpers/image-gateway";
import { decodeToRgbaViaGateway, encodePng } from "../helpers/imgproxy-golden";

const TEST_KEY = "736563726574";
const TEST_SALT = "68656C6C6F";
const keyBytes = Buffer.from(TEST_KEY, "hex");
const saltBytes = Buffer.from(TEST_SALT, "hex");

function signed(path: string, info = false): string {
    const signature = signImgproxyPath(path, keyBytes, saltBytes);
    return info ? `/info/${signature}${path}` : `/${signature}${path}`;
}

function gradient(width: number, height: number): Uint8ClampedArray {
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            const index = (y * width + x) * 4;
            data[index] = Math.round((x / Math.max(1, width - 1)) * 255);
            data[index + 1] = Math.round((y / Math.max(1, height - 1)) * 255);
            data[index + 2] = Math.round(((x + y) / Math.max(1, width + height - 2)) * 255);
            data[index + 3] = 255;
        }
    }
    return data;
}

function makePng(width: number, height: number): Buffer {
    return Buffer.from(encodePng({ width, height, data: gradient(width, height) }));
}

function base64Source(bytes: Uint8Array, mime: string, extension: string): string {
    const url = `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
    return `${Buffer.from(url).toString("base64url")}.${extension}`;
}

async function makePdf(): Promise<Buffer> {
    const child = Bun.spawn(["gs", "-q", "-sDEVICE=pdfwrite", "-o", "-", "-"], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
    });
    child.stdin.write("%!PS-Adobe-3.0\n72 72 scale\n1 0 0 setrgbcolor\n0 0 1 1 rectfill\nshowpage\n");
    child.stdin.end();
    const bytes = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    expect(await child.exited).toBe(0);
    return Buffer.from(bytes);
}

describe("imgproxy URL compatibility", () => {
    test("matches the documented signature vector", () => {
        const path = "/rs:fill:300:400:0/g:sm/aHR0cDovL2V4YW1w/bGUuY29tL2ltYWdl/cy9jdXJpb3NpdHku/anBn.png";
        expect(signImgproxyPath(path, keyBytes, saltBytes)).toBe(
            "oKfUtW34Dvo2BGQehJFR4Nr0_rIjOtdtzJ3QFsUcXH8",
        );
    });
});

describe("imgproxy request handling", () => {
    let gateway: ImageGatewayHandle;

    beforeAll(async () => {
        gateway = await startImageGateway({
            IMGPROXY_KEY: TEST_KEY,
            IMGPROXY_SALT: TEST_SALT,
            IMGPROXY_ALLOW_SECURITY_OPTIONS: "true",
        });
    });

    afterAll(async () => {
        await gateway.stop();
    });

    test("processes a signed data URL and strips PNG PLTE by default", async () => {
        const source = base64Source(makePng(40, 30), "image/png", "png");
        const response = await fetch(`${gateway.url}${signed(`/rs:fit:20:20/${source}`)}`);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("image/png");
        expect(response.headers.get("x-image-engine")).toBe("supacloud-image/rust");
        const outBytes = new Uint8Array(await response.arrayBuffer());
        expect(Buffer.from(outBytes).includes("PLTE")).toBe(false);
        const rgba = await decodeToRgbaViaGateway(gateway.url, outBytes);
        expect(rgba.width).toBe(20);
        expect(rgba.height).toBe(15);
    });

    test("rejects an unsigned request", async () => {
        const response = await fetch(`${gateway.url}/invalid/${base64Source(makePng(10, 10), "image/png", "png")}`);
        expect(response.status).toBe(403);
    });

    test("returns imgproxy info JSON including dominant_colors and colorspace", async () => {
        const source = base64Source(makePng(12, 8), "image/png", "png");
        const response = await fetch(`${gateway.url}${signed(`/s:1/f:1/d:1/cs:1/dc:1/${source}`, true)}`);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toContain("application/json");
        const info = (await response.json()) as Record<string, unknown>;
        expect(info.format).toBe("png");
        expect(info.width).toBe(12);
        expect(info.height).toBe(8);
        expect(info.orientation).toBe(1);
        expect(info.colorspace).toBe("srgb");
        expect(typeof info.dominant_colors).toBe("object");
    });

    test("returns raw source bytes", async () => {
        const png = makePng(10, 10);
        const response = await fetch(`${gateway.url}${signed(`/raw:1/${base64Source(png, "image/png", "png")}`)}`);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("image/png");
        expect(Buffer.from(await response.arrayBuffer()).equals(png)).toBe(true);
    });

    test("skips processing for matching formats unless transforms are present", async () => {
        const png = makePng(10, 10);
        const response = await fetch(`${gateway.url}${signed(`/skp:png/${base64Source(png, "image/png", "png")}`)}`);
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("image/png");
        expect(Buffer.from(await response.arrayBuffer()).equals(png)).toBe(true);

        const skippedOverride = await fetch(`${gateway.url}${signed(`/skp:png/hue:120/${base64Source(png, "image/png", "png")}`)}`);
        expect(skippedOverride.status).toBe(200);
        expect(Buffer.from(await skippedOverride.arrayBuffer()).equals(png)).toBe(false);
    });

    test("returns 404 for expired URLs and 400 for unknown options / invalid bitdepth", async () => {
        const source = base64Source(makePng(10, 10), "image/png", "png");
        const expired = await fetch(`${gateway.url}${signed(`/exp:1/${source}`)}`);
        expect(expired.status).toBe(404);

        const unknown = await fetch(`${gateway.url}${signed(`/not_an_option:1/${source}`)}`);
        expect(unknown.status).toBe(400);

        const badBitdepth = await fetch(`${gateway.url}${signed(`/bitdepth:9/${source}`)}`);
        expect(badBitdepth.status).toBe(400);
    });

    test("reports unconfigured ONNX options as 422 and rejects video/page options on raster images", async () => {
        const source = base64Source(makePng(10, 10), "image/png", "png");
        expect((await fetch(`${gateway.url}${signed(`/vts:1/${source}`)}`)).status).toBe(422);
        expect((await fetch(`${gateway.url}${signed(`/vta:1/${source}`)}`)).status).toBe(422);
        expect((await fetch(`${gateway.url}${signed(`/vtt:2:2/${source}`)}`)).status).toBe(422);
        expect((await fetch(`${gateway.url}${signed(`/vtk:1/${source}`)}`)).status).toBe(422);
        expect((await fetch(`${gateway.url}${signed(`/pg:1/${source}`)}`)).status).toBe(422);
        expect((await fetch(`${gateway.url}${signed(`/dd:1/${source}`)}`)).status).toBe(422);
        expect((await fetch(`${gateway.url}${signed(`/detect_objects:1/${source}`, true)}`)).status).toBe(422);
    });

    test("negotiates best format with Vary: Accept and supports GIF/SVG/max_result_dimension", async () => {
        const source = base64Source(makePng(60, 40), "image/png", "png");
        const bestRes = await fetch(`${gateway.url}${signed(`/rs:fit:30:20/f:best/${source}`)}`, {
            headers: { Accept: "image/webp,image/png" },
        });
        expect(bestRes.status).toBe(200);
        expect(bestRes.headers.get("vary")).toBe("Accept");

        const gifResponse = await fetch(`${gateway.url}${signed(`/f:gif/${base64Source(makePng(8, 8), "image/png", "png")}`)}`);
        expect(gifResponse.status).toBe(200);
        expect(gifResponse.headers.get("content-type")).toBe("image/gif");
        const gifBytes = new Uint8Array(await gifResponse.arrayBuffer());
        expect(String.fromCharCode(...gifBytes.slice(0, 3))).toBe("GIF");

        const roundtripPng = await fetch(`${gateway.url}${signed(`/rs:fit:4:4/f:png/${base64Source(gifBytes, "image/gif", "gif")}`)}`);
        expect(roundtripPng.status).toBe(200);
        expect(roundtripPng.headers.get("content-type")).toBe("image/png");

        const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="#ff0000"/></svg>');
        const svgResponse = await fetch(`${gateway.url}${signed(`/rs:fit:10:5/f:png/${base64Source(svg, "image/svg+xml", "svg")}`)}`);
        expect(svgResponse.status).toBe(200);
        const svgOut = await decodeToRgbaViaGateway(gateway.url, new Uint8Array(await svgResponse.arrayBuffer()));
        expect(svgOut.width).toBe(10);
        expect(svgOut.height).toBe(5);

        const mrdRes = await fetch(`${gateway.url}${signed(`/mrd:15/f:png/${base64Source(makePng(40, 20), "image/png", "png")}`)}`);
        expect(mrdRes.status).toBe(200);
        const mrdRgba = await decodeToRgbaViaGateway(gateway.url, new Uint8Array(await mrdRes.arrayBuffer()));
        expect(mrdRgba.width).toBe(15);
        expect(mrdRgba.height).toBe(8);
    });

    test.skipIf(!Bun.which("ffmpeg"))("extracts video first-frame cover, seeked frame, and info metadata via ffmpeg/ffprobe", async () => {
        const child = Bun.spawn([
            "ffmpeg",
            "-hide_banner",
            "-loglevel",
            "error",
            "-f",
            "lavfi",
            "-i",
            "color=c=red:s=32x24:d=1:r=10",
            "-f",
            "lavfi",
            "-i",
            "color=c=blue:s=32x24:d=1:r=10",
            "-filter_complex",
            "[0:v][1:v]concat=n=2:v=1:a=0",
            "-pix_fmt",
            "yuv420p",
            "-f",
            "mp4",
            "-movflags",
            "frag_keyframe+empty_moov",
            "pipe:1",
        ], { stdout: "pipe", stderr: "pipe" });
        const mp4 = new Uint8Array(await new Response(child.stdout).arrayBuffer());
        expect(await child.exited).toBe(0);

        const videoSource = base64Source(mp4, "video/mp4", "webp");
        const cover = await fetch(`${gateway.url}${signed(`/rs:fit:16:16/${videoSource}`)}`);
        expect(cover.status).toBe(200);
        expect(cover.headers.get("content-type")).toBe("image/webp");
        const coverRgba = await decodeToRgbaViaGateway(gateway.url, new Uint8Array(await cover.arrayBuffer()));
        expect(coverRgba.width).toBe(16);
        expect(coverRgba.height).toBe(12);

        const seeked = await fetch(`${gateway.url}${signed(`/vts:1.2/f:png/${videoSource}`)}`);
        expect(seeked.status).toBe(200);
        expect(seeked.headers.get("content-type")).toBe("image/png");
        const seekedRgba = await decodeToRgbaViaGateway(gateway.url, new Uint8Array(await seeked.arrayBuffer()));
        expect(seekedRgba.data[2]).toBeGreaterThan(200);
        expect(seekedRgba.data[0]).toBeLessThan(40);

        if (Bun.which("ffprobe")) {
            const info = await fetch(`${gateway.url}${signed(`/vm:1/${videoSource}`, true)}`);
            expect(info.status).toBe(200);
            expect(await info.json()).toMatchObject({
                width: 32,
                height: 24,
                format: "mp4",
                video_meta: { codec: expect.any(String) },
            });
        }

        const tileRes = await fetch(`${gateway.url}${signed(`/vtt:0.45:2:2:32:24/f:png/${videoSource}`)}`);
        expect(tileRes.status).toBe(200);
        const tileRgba = await decodeToRgbaViaGateway(gateway.url, new Uint8Array(await tileRes.arrayBuffer()));
        expect(tileRgba.width).toBe(64);
        expect(tileRgba.height).toBe(48);

        const animRes = await fetch(`${gateway.url}${signed(`/vta:0:80:2:32:24/f:webp/${videoSource}`)}`);
        expect(animRes.status).toBe(200);
        expect(animRes.headers.get("content-type")).toBe("image/webp");
        expect(Buffer.from(await animRes.arrayBuffer()).includes("ANIM")).toBe(true);

        const keyframeRes = await fetch(`${gateway.url}${signed(`/vtk:1/f:png/${videoSource}`)}`);
        expect(keyframeRes.status).toBe(200);
        const kfRgba = await decodeToRgbaViaGateway(gateway.url, new Uint8Array(await keyframeRes.arrayBuffer()));
        expect(kfRgba.width).toBe(32);
    });

    test.skipIf(!Bun.which("pdftocairo") || !Bun.which("pdfinfo") || !Bun.which("gs"))(
        "rasterizes PDF pages and reports their page count",
        async () => {
            const pdf = await makePdf();
            const url = `data:application/pdf;base64,${pdf.toString("base64")}`;
            const source = `${Buffer.from(url).toString("base64url")}.png`;

            const response = await fetch(`${gateway.url}${signed(`/rs:fit:32:32/${source}`)}`);
            expect(response.status).toBe(200);
            expect(response.headers.get("content-type")).toBe("image/png");
            const rgba = await decodeToRgbaViaGateway(gateway.url, new Uint8Array(await response.arrayBuffer()));
            expect(rgba.width).toBeGreaterThan(0);
            expect(rgba.width).toBeLessThanOrEqual(32);

            const info = await fetch(`${gateway.url}${signed(`/${source}`, true)}`);
            expect(info.status).toBe(200);
            expect(await info.json()).toMatchObject({ format: "pdf", mime_type: "application/pdf", pages: 1 });
        },
    );

    test("answers CORS preflight before bearer auth", async () => {
        const authGateway = await startImageGateway({
            IMGPROXY_KEY: TEST_KEY,
            IMGPROXY_SALT: TEST_SALT,
            IMGPROXY_SECRET: "secret",
            IMGPROXY_ALLOW_ORIGIN: "*",
        });
        try {
            const preflight = await fetch(`${authGateway.url}/rs:fit:1:1/plain/http://example.com/a.png`, {
                method: "OPTIONS",
                headers: { Origin: "https://example.com" },
            });
            expect(preflight.status).toBe(204);
            expect(preflight.headers.get("access-control-allow-origin")).toBe("*");

            const unauthorized = await fetch(`${authGateway.url}${signed(`/rs:fit:1:1/${base64Source(makePng(4, 4), "image/png", "png")}`)}`);
            expect(unauthorized.status).toBe(401);

            const authorized = await fetch(
                `${authGateway.url}${signed(`/rs:fit:2:2/${base64Source(makePng(4, 4), "image/png", "png")}`)}`,
                { headers: { Authorization: "Bearer secret" } },
            );
            expect(authorized.status).toBe(200);
        } finally {
            await authGateway.stop();
        }
    });

    test("reads local sources and verifies hashsums", async () => {
        const root = mkdtempSync(join(tmpdir(), "supacloud-imgproxy-"));
        const png = makePng(10, 10);
        writeFileSync(join(root, "test.png"), png);
        const localGateway = await startImageGateway({
            IMGPROXY_KEY: TEST_KEY,
            IMGPROXY_SALT: TEST_SALT,
            IMGPROXY_LOCAL_FILESYSTEM_ROOT: root,
        });
        try {
            const digest = createHash("sha256").update(png).digest("hex");
            const response = await fetch(`${localGateway.url}${signed(`/rs:fit:5:5/hs:sha256:${digest}/plain/local://test.png`)}`);
            expect(response.status).toBe(200);
            const bad = await fetch(`${localGateway.url}${signed(`/rs:fit:5:5/hs:sha256:${"0".repeat(64)}/plain/local://test.png`)}`);
            expect(bad.status).toBe(422);
        } finally {
            await localGateway.stop();
            rmSync(root, { recursive: true, force: true });
        }
    });

    test("supports progressive JPEG, Adam7 PNG, lossless WebP, Display P3 ICC write-back, and animated WebP controls", async () => {
        const pngSource = base64Source(makePng(16, 12), "image/png", "png");

        // Progressive JPEG (SOF2 marker 0xFF 0xC2)
        const jpgRes = await fetch(`${gateway.url}${signed(`/jpgo:1:1:0:0:1/f:jpeg/${pngSource}`)}`);
        expect(jpgRes.status).toBe(200);
        const jpgBytes = Buffer.from(await jpgRes.arrayBuffer());
        expect(jpgBytes.includes(Buffer.from([0xff, 0xc2]))).toBe(true);

        // Adam7 interlaced PNG (IHDR interlace byte at offset 28 == 1), then re-encode via gateway to verify decoded dimensions
        const interlacedRes = await fetch(`${gateway.url}${signed(`/pngo:1:0/f:png/${pngSource}`)}`);
        expect(interlacedRes.status).toBe(200);
        const interlacedBytes = new Uint8Array(await interlacedRes.arrayBuffer());
        expect(interlacedBytes[28]).toBe(1);
        const unInterlacedRes = await fetch(
            `${gateway.url}${signed(`/rs:fit:16:12/f:png/${base64Source(interlacedBytes, "image/png", "png")}`)}`,
        );
        expect(unInterlacedRes.status).toBe(200);
        const interlacedRgba = await decodeToRgbaViaGateway(gateway.url, new Uint8Array(await unInterlacedRes.arrayBuffer()));
        expect(interlacedRgba.width).toBe(16);
        expect(interlacedRgba.height).toBe(12);

        // BlurHash in /info
        const bhRes = await fetch(`${gateway.url}${signed(`/bh:4:3/${pngSource}`, true)}`);
        expect(bhRes.status).toBe(200);
        const bhJson = (await bhRes.json()) as Record<string, unknown>;
        expect(typeof bhJson.blurhash).toBe("string");
        expect((bhJson.blurhash as string).length).toBe(28);

        // Pango rich-text watermark rendering
        const wmtMarkup = Buffer.from('<span foreground="#ff0000" background="#00ff00"><b>OK</b></span>').toString("base64url");
        const wmtRes = await fetch(`${gateway.url}${signed(`/wmt:${wmtMarkup}:ce:20:000000/f:png/${pngSource}`)}`);
        expect(wmtRes.status).toBe(200);
        const wmtRgba = await decodeToRgbaViaGateway(gateway.url, new Uint8Array(await wmtRes.arrayBuffer()));
        expect(wmtRgba.width).toBe(16);
        expect(wmtRgba.height).toBe(12);

        // Lossless WebP (VP8L chunk) + named Display P3 ICC write-back reflected in /info
        const p3Res = await fetch(`${gateway.url}${signed(`/webpo:lossless:1/cp:display-p3/f:webp/${pngSource}`)}`);
        expect(p3Res.status).toBe(200);
        const p3Bytes = Buffer.from(await p3Res.arrayBuffer());
        expect(p3Bytes.includes("VP8L")).toBe(true);
        expect(p3Bytes.includes("ICCP")).toBe(true);
        const p3InfoRes = await fetch(`${gateway.url}${signed(`/cs:1/${base64Source(p3Bytes, "image/webp", "webp")}`, true)}`);
        expect(p3InfoRes.status).toBe(200);
        const p3Info = (await p3InfoRes.json()) as Record<string, unknown>;
        expect(p3Info.colorspace).toBe("display-p3");

        // 2-frame 2x2 GIF89a (red frame 0, green frame 1)
        const gif2Frames = Buffer.from([
            // Header GIF89a + LSD (2x2, GCT flag=1, 2 colors)
            0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x02, 0x00, 0x02, 0x00, 0x80, 0x00, 0x00,
            // Global Color Table: idx0=red, idx1=green
            0xff, 0x00, 0x00, 0x00, 0xff, 0x00,
            // Netscape 2.0 loop block
            0x21, 0xff, 0x0b, 0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
            0x03, 0x01, 0x00, 0x00, 0x00,
            // Frame 0 GCE (delay 50ms) + Image Descriptor + LZW [4, 0, 6, 0, 5]
            0x21, 0xf9, 0x04, 0x00, 0x05, 0x00, 0x00, 0x00,
            0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00,
            0x02, 0x02, 0x84, 0x51, 0x00,
            // Frame 1 GCE (delay 50ms) + Image Descriptor + LZW [4, 1, 6, 1, 5]
            0x21, 0xf9, 0x04, 0x00, 0x05, 0x00, 0x00, 0x00,
            0x2c, 0x00, 0x00, 0x00, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00,
            0x02, 0x02, 0x8c, 0x53, 0x00,
            // Trailer
            0x3b,
        ]);
        const animSrc = base64Source(gif2Frames, "image/gif", "gif");

        const animInfoRes = await fetch(`${gateway.url}${signed(`/f:1/${animSrc}`, true)}`);
        expect(animInfoRes.status).toBe(200);
        expect(await animInfoRes.json()).toMatchObject({ format: "gif", pages: 2, animated: true });

        const animResizeRes = await fetch(`${gateway.url}${signed(`/rs:fit:8:8/f:webp/${animSrc}`)}`);
        expect(animResizeRes.status).toBe(200);
        const animWebpOut = Buffer.from(await animResizeRes.arrayBuffer());
        expect(animWebpOut.includes("ANIM")).toBe(true);

        const daRes = await fetch(`${gateway.url}${signed(`/da:1/rs:fit:8:8/f:webp/${animSrc}`)}`);
        expect(daRes.status).toBe(200);
        expect(Buffer.from(await daRes.arrayBuffer()).includes("ANIM")).toBe(false);

        const mafRes = await fetch(`${gateway.url}${signed(`/maf:1/rs:fit:8:8/${animSrc}`)}`);
        expect(mafRes.status).toBe(422);
    });
});
