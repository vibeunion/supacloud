import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getImgproxyConfig, resetImgproxyConfigCache } from "../../src/image-service/imgproxy/config";
import { handleImgproxyRequest } from "../../src/image-service/imgproxy/handler";
import { createImageServiceHandler } from "../../src/image-service/server";
import { signPath } from "../../src/image-service/imgproxy/signature";

const TEST_KEY = "736563726574";
const TEST_SALT = "68656C6C6F";
const keyBytes = Buffer.from(TEST_KEY, "hex");
const saltBytes = Buffer.from(TEST_SALT, "hex");
const originalEnv = { ...process.env };
const directory = mkdtempSync(join(tmpdir(), "imgproxy-video-"));
const videoPath = join(directory, "cover.mp4");
const hasFfmpeg = Boolean(Bun.which("ffmpeg")) && Boolean(Bun.which("ffprobe"));

if (hasFfmpeg) {
    const generated = Bun.spawnSync([
        "ffmpeg", "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", "testsrc2=size=160x120:rate=10:duration=2",
        "-c:v", "mpeg4", "-q:v", "2", videoPath,
    ], { stdout: "pipe", stderr: "pipe" });
    if (generated.exitCode !== 0) {
        throw new Error(`ffmpeg fixture failed: ${generated.stderr.toString()}`);
    }
}

function configure(overrides: Record<string, string> = {}): void {
    for (const key of Object.keys(process.env)) {
        if (key.startsWith("IMGPROXY_")) delete process.env[key];
    }
    process.env["IMGPROXY_KEY"] = TEST_KEY;
    process.env["IMGPROXY_SALT"] = TEST_SALT;
    process.env["IMGPROXY_LOCAL_FILESYSTEM_ROOT"] = directory;
    Object.assign(process.env, overrides);
    resetImgproxyConfigCache();
}

function signed(path: string, info = false): string {
    const signature = signPath(path, keyBytes, saltBytes);
    return info ? `/info/${signature}${path}` : `/${signature}${path}`;
}

function call(path: string): Promise<Response> {
    const url = new URL(`http://image.local${path}`);
    return handleImgproxyRequest(new Request(url), url);
}

afterAll(() => {
    for (const key of Object.keys(process.env)) {
        if (key.startsWith("IMGPROXY_")) delete process.env[key];
    }
    for (const [key, value] of Object.entries(originalEnv)) {
        if (key.startsWith("IMGPROXY_") && value !== undefined) process.env[key] = value;
    }
    resetImgproxyConfigCache();
    rmSync(directory, { recursive: true, force: true });
});

describe.skipIf(!hasFfmpeg)("video cover frames", () => {
    test("extracts the first frame as an image", async () => {
        configure();
        const response = await call(signed("/rs:fit:80:60/plain/local://cover.mp4@png"));
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("image/png");
        const bytes = new Uint8Array(await response.arrayBuffer());
        expect(bytes.byteLength).toBeGreaterThan(100);
        // PNG IHDR width/height.
        expect(Array.from(bytes.slice(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
        expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(16)).toBe(80);
        expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(20)).toBe(60);
    });

    test("honours video_thumbnail_second and rejects page", async () => {
        configure();
        const first = await call(signed("/f:png/plain/local://cover.mp4"));
        const later = await call(signed("/f:png/vts:1/plain/local://cover.mp4"));
        expect(first.status).toBe(200);
        expect(later.status).toBe(200);
        const firstBytes = new Uint8Array(await first.arrayBuffer());
        const laterBytes = new Uint8Array(await later.arrayBuffer());
        expect(Buffer.from(firstBytes).equals(Buffer.from(laterBytes))).toBe(false);

        const page = await call(signed("/f:png/pg:1/plain/local://cover.mp4"));
        expect(page.status).toBe(422);
    });

    test("extracts a frame through the authenticated POST transform path", async () => {
        configure();
        const body = new Uint8Array(await Bun.file(videoPath).arrayBuffer());
        const response = await createImageServiceHandler()(new Request(
            "http://image.local/80x60/filters:format(png)",
            {
                method: "POST",
                headers: {
                    "content-type": "video/mp4",
                    "x-supacloud-video-second": "1",
                },
                body,
            },
        ));
        expect(response.status).toBe(200);
        expect(response.headers.get("content-type")).toBe("image/png");
        const bytes = new Uint8Array(await response.arrayBuffer());
        expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(16)).toBe(80);
        expect(new DataView(bytes.buffer, bytes.byteOffset).getUint32(20)).toBe(60);
    });

    test("returns 422 instead of 500 when ffmpeg is unavailable", async () => {
        configure({ IMGPROXY_FFMPEG_PATH: "/nonexistent/ffmpeg" });
        const response = await call(signed("/f:png/plain/local://cover.mp4"));
        expect(response.status).toBe(422);

        const body = new Uint8Array(await Bun.file(videoPath).arrayBuffer());
        const post = await createImageServiceHandler()(new Request(
            "http://image.local/80x60/filters:format(png)",
            { method: "POST", headers: { "content-type": "video/mp4" }, body },
        ));
        expect(post.status).toBe(422);
    });

    test("reports video metadata through /info", async () => {
        configure();
        const response = await call(signed("/plain/local://cover.mp4", true));
        expect(response.status).toBe(200);
        const info = await response.json() as { format: string; mime_type: string; width: number; height: number; duration: number };
        expect(info.format).toBe("video");
        expect(info.mime_type).toStartWith("video/");
        expect(info.width).toBe(160);
        expect(info.height).toBe(120);
        expect(info.duration).toBeGreaterThan(1.5);
    });
});
