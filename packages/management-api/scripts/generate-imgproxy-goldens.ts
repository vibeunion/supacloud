/**
 * Regenerate the imgproxy golden fixtures used by `imgproxy-golden.test.ts`.
 *
 * The fixtures are committed so normal tests need neither Docker nor the
 * upstream binary. Run this only when intentionally changing the pinned
 * imgproxy version or the source image:
 *
 *   bun run golden:imgproxy
 */
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Transformer } from "@napi-rs/image";

const IMGPROXY_VERSION = "v4.0.26";
const IMAGE = `ghcr.io/imgproxy/imgproxy:${IMGPROXY_VERSION}`;
const CONTAINER = `supacloud-imgproxy-golden-${process.pid}`;
const PORT = process.env["IMGPROXY_GOLDEN_PORT"] ?? "18080";
const directory = join(import.meta.dir, "..", "tests", "fixtures", "imgproxy-golden");

const CASES = [
    ["scale.png", "/unsafe/rs:fit:128:96/plain/local:///source.png@png"],
    ["resize-fill.png", "/unsafe/rs:fill:120:120/plain/local:///source.png@png"],
    ["crop.png", "/unsafe/c:120:90/g:ce/plain/local:///source.png@png"],
    ["rotate.png", "/unsafe/rot:90/plain/local:///source.png@png"],
    ["format-jpeg.jpeg", "/unsafe/f:jpeg/q:80/plain/local:///source.png"],
    ["quality-webp.webp", "/unsafe/f:webp/q:50/plain/local:///source.png"],
] as const;

function sourcePng(): Uint8Array {
    const width = 256;
    const height = 192;
    const data = new Uint8ClampedArray(width * height * 4);
    for (let y = 0; y < height; y += 1) {
        for (let x = 0; x < width; x += 1) {
            const index = (y * width + x) * 4;
            data[index] = Math.round(60 + 180 * x / (width - 1));
            data[index + 1] = Math.round(40 + 160 * y / (height - 1));
            data[index + 2] = Math.round(180 * Math.sin((x + y) / (width + height) * Math.PI));
            data[index + 3] = 255;
            const cx = x - 150;
            const cy = y - 90;
            if (cx * cx + cy * cy < 32 * 32) {
                data[index] = 235;
                data[index + 1] = 60;
                data[index + 2] = 80;
            }
            if (x > 16 && x < 64 && y > 16 && y < 64) {
                const value = ((Math.floor((x - 16) / 8) + Math.floor((y - 16) / 8)) % 2) ? 35 : 225;
                data[index] = value;
                data[index + 1] = value;
                data[index + 2] = value;
            }
        }
    }
    return new Uint8Array(Transformer.fromRgbaPixels(data, width, height).pngSync());
}

function run(command: string[], options: { allowFailure?: boolean } = {}): ReturnType<typeof Bun.spawnSync> {
    const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
    if (result.exitCode !== 0 && !options.allowFailure) {
        throw new Error(`${command.join(" ")} failed: ${result.stderr.toString()}`);
    }
    return result;
}

if (!Bun.which("docker")) {
    throw new Error("Docker is required to regenerate imgproxy goldens");
}

mkdirSync(directory, { recursive: true });
await Bun.write(join(directory, "source.png"), sourcePng());

try {
    run(["docker", "rm", "-f", CONTAINER], { allowFailure: true });
    run([
        "docker", "run", "-d", "--rm", "--name", CONTAINER,
        "-p", `127.0.0.1:${PORT}:8080`,
        "-e", "IMGPROXY_ALLOWED_SOURCES=local://",
        "-e", "IMGPROXY_LOCAL_FILESYSTEM_ROOT=/images",
        "-v", `${directory}:/images:ro`,
        IMAGE,
    ]);

    for (let attempt = 0; attempt < 50; attempt += 1) {
        const ready = run([
            "curl", "-fsS", `http://127.0.0.1:${PORT}/health`,
        ], { allowFailure: true });
        if (ready.exitCode === 0) break;
        await Bun.sleep(200);
    }

    for (const [name, path] of CASES) {
        const response = await fetch(`http://127.0.0.1:${PORT}${path}`);
        if (!response.ok) {
            throw new Error(`${name}: imgproxy returned ${response.status}: ${await response.text()}`);
        }
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.byteLength === 0) throw new Error(`${name}: empty imgproxy response`);
        await Bun.write(join(directory, name), bytes);
        console.log(`wrote ${name} (${bytes.byteLength} bytes)`);
    }
} finally {
    run(["docker", "rm", "-f", CONTAINER], { allowFailure: true });
}

// The health probe and source file are not fixtures.
rmSync(join(directory, "health"), { force: true });
