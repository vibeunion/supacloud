import { expect, test } from "bun:test";
import {
    detectMediaKind,
    inspectPdf,
    renderPdfPage,
} from "../../src/image-service/media";
import { getImgproxyConfig, resetImgproxyConfigCache } from "../../src/image-service/imgproxy/config";

test("detects PDF sources without misclassifying raster images", () => {
    expect(detectMediaKind(new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d]))).toBe("pdf");
    expect(detectMediaKind(new Uint8Array(), "pdf", "application/pdf")).toBe("pdf");
    expect(detectMediaKind(new Uint8Array(), "png", "image/png")).toBeUndefined();
});

test("does not mistake AVIF/HEIC ISO brands for video", () => {
    const avif = new Uint8Array(32);
    avif.set([0x66, 0x74, 0x79, 0x70], 4);
    avif.set([0x61, 0x76, 0x69, 0x66], 8);
    expect(detectMediaKind(avif, undefined, "image/avif")).toBeUndefined();
    expect(detectMediaKind(avif)).toBeUndefined();

    const heif = new Uint8Array(32);
    heif.set([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70], 0);
    heif.set([0x69, 0x73, 0x6f, 0x6d], 8);
    heif.set([0x68, 0x65, 0x69, 0x66], 16);
    expect(detectMediaKind(heif)).toBeUndefined();

    const mp4 = new Uint8Array(32);
    mp4.set([0x66, 0x74, 0x79, 0x70], 4);
    mp4.set([0x69, 0x73, 0x6f, 0x6d], 8);
    expect(detectMediaKind(mp4)).toBe("video");
});

test("renders a PDF page when pdftocairo is installed", async () => {
    if (!Bun.which("pdftocairo") || !Bun.which("gs")) return;
    resetImgproxyConfigCache();
    const config = getImgproxyConfig();
    const child = Bun.spawn([
        "gs",
        "-q",
        "-sDEVICE=pdfwrite",
        "-o",
        "-",
        "-",
    ], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    child.stdin.write("%!PS-Adobe-3.0\n72 72 scale\n1 0 0 setrgbcolor\n0 0 1 1 rectfill\nshowpage\n");
    child.stdin.end();
    const input = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    expect(await child.exited).toBe(0);
    const output = await renderPdfPage(input, 1, config);
    expect(output.slice(0, 8)).toEqual(new Uint8Array([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]));
});

test("inspects PDF page count when pdfinfo is installed", async () => {
    if (!Bun.which("pdfinfo") || !Bun.which("gs")) return;
    resetImgproxyConfigCache();
    const config = getImgproxyConfig();
    const child = Bun.spawn([
        "gs",
        "-q",
        "-sDEVICE=pdfwrite",
        "-o",
        "-",
        "-",
    ], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    child.stdin.write("%!PS-Adobe-3.0\nshowpage\n");
    child.stdin.end();
    const input = new Uint8Array(await new Response(child.stdout).arrayBuffer());
    expect(await child.exited).toBe(0);
    await expect(inspectPdf(input, config)).resolves.toEqual({ pages: 1 });
});
