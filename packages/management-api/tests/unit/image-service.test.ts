import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "bun";
import { startImageGateway, type ImageGatewayHandle } from "../helpers/image-gateway";

const repoRoot = join(import.meta.dir, "../../../..");
const readRepoFile = (relativePath: string) => readFileSync(join(repoRoot, relativePath), "utf8");

test("config.env does not deploy imagor", () => {
  const template = readRepoFile("config.env");
  expect(template).not.toContain("IMAGOR_IMAGE");
  expect(template).not.toContain("IMAGINARY_IMAGE");
  expect(template).not.toContain("shumc/imagor");
});

test("config.env exposes imgproxy signature settings", () => {
  const template = readRepoFile("config.env");
  expect(template).toContain("IMGPROXY_KEY");
  expect(template).toContain("IMGPROXY_SALT");
  expect(template).toContain("IMGPROXY_ALLOWED_SOURCES");
  expect(template).toContain("IMGPROXY_LOCAL_FILESYSTEM_ROOT");
  expect(template).toContain("IMGPROXY_SOURCE_URL_ENCRYPTION_KEY");
  expect(template).toContain("IMGPROXY_SECRET");
});

test("install.sh deploys the Rust image gateway without an imagor fallback", () => {
  const installer = readRepoFile("install.sh");
  expect(installer).toContain("install_image_service_binary()");
  expect(installer).toContain("deploy_image_service()");
  expect(installer).toContain("supacloud-image.service");
  expect(installer).toContain("scripts/build_supacloud_image.sh");
  expect(installer).toContain("crates/image-gateway/target/release/supacloud-image");
  expect(installer).toContain("IMGPROXY_KEY");
  expect(installer).toContain("IMGPROXY_SALT");
  expect(installer).toContain("IMGPROXY_ALLOWED_SOURCES");
  expect(installer).not.toContain("--name supacloud-imagor");
  expect(installer).not.toContain("IMAGOR_IMAGE");
});

test("supacloud-image systemd unit has sandboxing and memory limits", () => {
  const unit = readRepoFile("infrastructure/systemd/supacloud-image.service");
  expect(unit).toContain("Description=SupaCloud Image Service");
  expect(unit).toContain("Environment=IMAGE_SERVICE_PORT=9010");
  expect(unit).toContain("Environment=IMAGE_SERVICE_HOST=127.0.0.1");
  expect(unit).toContain("ExecStart=/usr/local/bin/supacloud-image");
  expect(unit).toContain("NoNewPrivileges=true");
  expect(unit).toContain("MemoryHigh=512M");
  expect(unit).toContain("MemoryMax=1G");
});

test("scripts/build_supacloud_image.sh compiles the Rust gateway", () => {
  const buildScript = readRepoFile("scripts/build_supacloud_image.sh");
  expect(buildScript).toContain("crates/image-gateway");
  expect(buildScript).toContain("cargo build --release --locked");
  expect(buildScript).not.toContain("bun build src/image-service/main.ts");
  expect(buildScript).not.toContain("@napi-rs/image");
});

test("scripts/build_supacloud_image.sh supports explicit cross-build targets and onnx variants", () => {
  const buildScript = readRepoFile("scripts/build_supacloud_image.sh");
  expect(buildScript).toContain("--target");
  expect(buildScript).toContain("--outfile");
  expect(buildScript).toContain("--onnx");
  expect(buildScript).toContain("--all");
  expect(buildScript).toContain("SUPACLOUD_IMAGE_TARGET");
  expect(buildScript).toContain("x86_64-unknown-linux-gnu");
  expect(buildScript).toContain("aarch64-unknown-linux-gnu");
});

// A valid 2x2 red RGB (no-alpha) PNG image with correct IDAT chunk CRC
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGP4z8AARAwQCgAf7gP9i18U1AAAAABJRU5ErkJggg==";
const tinyPngBytes = Buffer.from(TINY_PNG_BASE64, "base64");

let gateway: ImageGatewayHandle;

beforeAll(async () => {
  gateway = await startImageGateway();
});

afterAll(async () => {
  await gateway.stop();
});

test("Rust image gateway responds to /healthcheck", async () => {
  const res = await fetch(`${gateway.url}/healthcheck`);
  expect(res.status).toBe(200);
  expect(res.headers.get("x-image-engine")).toBe("supacloud-image/rust");
  const data = (await res.json()) as { status: string; engine: string; imgproxy: boolean };
  expect(data.status).toBe("healthy");
  expect(data.engine).toBe("supacloud-image/rust");
  expect(data.imgproxy).toBe(true);
});

test("transforms PNG to lossy WebP", async () => {
  const res = await fetch(
    `${gateway.url}/fit-in/100x100/filters:format(webp):quality(80):brightness(10)/`,
    {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: tinyPngBytes as unknown as BodyInit,
    },
  );

  expect(res.status).toBe(200);
  expect(res.headers.get("x-image-engine")).toBe("supacloud-image/rust");
  expect(res.headers.get("content-type")).toBe("image/webp");
  const buffer = await res.arrayBuffer();
  expect(buffer.byteLength).toBeGreaterThan(0);
  expect(String.fromCharCode(...new Uint8Array(buffer.slice(0, 4)))).toBe("RIFF");
  expect(String.fromCharCode(...new Uint8Array(buffer.slice(8, 12)))).toBe("WEBP");
});

test("extracts image metadata JSON using /meta/", async () => {
  const res = await fetch(`${gateway.url}/meta/`, {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: tinyPngBytes as unknown as BodyInit,
  });

  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("application/json");
  const meta = (await res.json()) as {
    width: number;
    height: number;
    format: string;
    has_alpha: boolean;
    size_bytes: number;
  };
  expect(meta.width).toBe(2);
  expect(meta.height).toBe(2);
  expect(meta.format).toBe("png");
  expect(meta.has_alpha).toBe(false);
  expect(meta.size_bytes).toBe(tinyPngBytes.byteLength);
});

test("negotiates AVIF via Accept and sets Vary", async () => {
  const res = await fetch(`${gateway.url}/50x50/`, {
    method: "POST",
    headers: {
      "Content-Type": "image/png",
      Accept: "image/avif,image/webp,*/*",
    },
    body: tinyPngBytes as unknown as BodyInit,
  });

  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/avif");
  expect(res.headers.get("vary")).toBe("Accept");
});

test("supports smartcrop", async () => {
  const res = await fetch(
    `${gateway.url}/fit-in/32x32/smart/filters:format(webp):quality(80)/`,
    {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: tinyPngBytes as unknown as BodyInit,
    },
  );

  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/webp");
});

test("applies a text watermark", async () => {
  const encoded = Buffer.from("ACME", "utf8").toString("base64url");
  const res = await fetch(
    `${gateway.url}/fit-in/64x0/filters:format(webp):quality(80):text(b64%3A${encoded},center,bottom,sans%20bold%2024,white,80,,0,low,false,word)/`,
    {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: tinyPngBytes as unknown as BodyInit,
    },
  );

  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/webp");
});

test("applies an image watermark from the request header", async () => {
  const res = await fetch(
    `${gateway.url}/fit-in/64x0/filters:format(webp):quality(80):watermark(b64%3AaHR0cDovL2V4YW1wbGUuY29tL3dtLnBuZw,center,center,50,16,16)/`,
    {
      method: "POST",
      headers: {
        "Content-Type": "image/png",
        "X-SupaCloud-Watermark-Image": Buffer.from(tinyPngBytes).toString("base64"),
      },
      body: tinyPngBytes as unknown as BodyInit,
    },
  );

  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/webp");
});

test("accepts AVIF input", async () => {
  const avifRes = await fetch(
    `${gateway.url}/filters:format(avif):quality(60)/`,
    {
      method: "POST",
      headers: { "Content-Type": "image/png" },
      body: tinyPngBytes as unknown as BodyInit,
    },
  );
  expect(avifRes.status).toBe(200);
  const avif = new Uint8Array(await avifRes.arrayBuffer());

  const res = await fetch(
    `${gateway.url}/fit-in/64x0/filters:format(webp):quality(80)/`,
    {
      method: "POST",
      headers: { "Content-Type": "image/avif" },
      body: avif as unknown as BodyInit,
    },
  );

  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/webp");
});

test("rejects an empty payload", async () => {
  const res = await fetch(`${gateway.url}/fit-in/100x100/`, {
    method: "POST",
    body: new Uint8Array(),
  });

  expect(res.status).toBe(400);
  expect(await res.text()).toContain("Empty image payload");
});

test.skipIf(!Bun.which("ffmpeg"))("extracts a video first-frame cover via POST", async () => {
  const child = spawn([
    "ffmpeg",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=green:s=16x16:d=1",
    "-f",
    "mp4",
    "-movflags",
    "frag_keyframe+empty_moov",
    "pipe:1",
  ], { stdout: "pipe", stderr: "pipe" });
  const mp4 = new Uint8Array(await new Response(child.stdout).arrayBuffer());
  expect(await child.exited).toBe(0);

  const res = await fetch(
    `${gateway.url}/fit-in/32x32/filters:format(webp):quality(80)/`,
    {
      method: "POST",
      headers: { "Content-Type": "video/mp4" },
      body: mp4 as unknown as BodyInit,
    },
  );

  expect(res.status).toBe(200);
  expect(res.headers.get("content-type")).toBe("image/webp");
  const buffer = await res.arrayBuffer();
  expect(String.fromCharCode(...new Uint8Array(buffer.slice(0, 4)))).toBe("RIFF");
  expect(String.fromCharCode(...new Uint8Array(buffer.slice(8, 12)))).toBe("WEBP");
});
