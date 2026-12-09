import { describe, expect, spyOn, test } from "bun:test";
import {
    assertSupportedImageTransform,
    buildImageTransformRequest,
    classifyPdfProcessingErrorCode,
    ImageTransformRequestError,
    parsePdfPagesSpec,
    resolveImageTransformUrlMaxBytes,
    resolveTransformSnapBuckets,
    runImageTransformFromUrl,
    runVideoFrameFromUrl,
    snapDimension,
} from "../../src/services/image-transform.service";

describe("image transform request", () => {
    test("builds a fit-in thumbnail path", () => {
        const request = buildImageTransformRequest({ width: 64, format: "png", quality: 70 }, "thumbnail");
        expect(request.path).toBe("/fit-in/64x0/filters:format(png):quality(70)/");
        expect(request.outputFormat).toBe("png");
    });

    test("smartcrop adds the smart segment", () => {
        const request = buildImageTransformRequest({ width: 300, height: 300 }, "smartcrop");
        expect(request.path).toContain("/smart/");
    });

    test("watermark encodes text as base64url", () => {
        const request = buildImageTransformRequest({ text: "ACME" }, "watermark");
        const path = decodeURIComponent(request.path);
        expect(path).toContain("text(b64:");
        expect(path).toContain(Buffer.from("ACME").toString("base64url"));
    });

    test("implements imgproxy-style transform parameters instead of rejecting them", () => {
        const request = buildImageTransformRequest({
            width: 64,
            upscale: "true",
            trim: "true",
            pixelate: "4",
            saturation: "1.5",
            max_bytes: "100000",
        });
        expect(request.path).toContain("upscale(1)");
        expect(request.path).toContain("trim(");
        expect(request.path).toContain("pixelate(4)");
        expect(request.path).toContain("saturation(1.5)");
        expect(request.path).toContain("max_bytes(100000)");
    });

    test("no_upscale maps to an explicit enlarge guard", () => {
        const request = buildImageTransformRequest({ width: 64, no_upscale: "1" });
        expect(request.path).toContain("no_upscale(1)");
    });

    test("still drops parameters with no imgproxy meaning", () => {
        const request = buildImageTransformRequest({ width: 64, blurhash: "abc", thumbhash: "def" });
        expect(request.path).toBe("/64x0/filters:format(webp):quality(80)/");
    });

    test("hue, modulate, bitdepth and video_thumbnail_second map to filter segments and validate bounds", () => {
        const request = buildImageTransformRequest({
            hue: "90",
            modulate: "1.2,0.8,45",
            bitdepth: "4",
            video_thumbnail_second: "1.5",
        });
        expect(request.path).toContain("hue(90)");
        expect(decodeURIComponent(request.path)).toContain("modulate(1.2,0.8,45)");
        expect(request.path).toContain("bitdepth(4)");
        expect(request.path).toContain("vts(1.5)");

        expect(() => buildImageTransformRequest({ bitdepth: "9" })).toThrow(/bitdepth/i);
        expect(() => buildImageTransformRequest({ hue: "not-a-number" })).toThrow(/hue/i);
        expect(() => buildImageTransformRequest({ vts: "-1" })).toThrow(/video_thumbnail_second/i);
    });

    test("format=origin preserves original format and disables Accept negotiation", () => {
        const request = buildImageTransformRequest({ format: "origin" }, "standard", "image/avif,image/webp");
        expect(request.preserveOriginFormat).toBe(true);
        expect(request.outputFormat).toBeNull();
        expect(request.path).not.toContain("format(");
        expect(request.path).toBe("/filters:quality(80)/");
    });

    test("supports gif output format", () => {
        const request = buildImageTransformRequest({ format: "gif" });
        expect(request.path).toContain("format(gif)");
        expect(request.outputFormat).toBe("gif");
    });

    test("allows gravity on standard transforms and combines smartcrop + watermark + blur under auto", () => {
        const standardWithGravity = buildImageTransformRequest({
            width: 300,
            height: 300,
            gravity: "north",
        }, "standard");
        expect(standardWithGravity.path).toContain("gravity(north)");

        const combined = buildImageTransformRequest({
            width: 400,
            height: 400,
            smart: "1",
            blur: 3,
            text: "ACME",
        }, "auto");
        expect(combined.path).toContain("/smart/");
        expect(combined.path).toContain("blur(3)");
        expect(decodeURIComponent(combined.path)).toContain("text(b64:");

        const resizeSmartcrop = buildImageTransformRequest({
            width: 300,
            height: 300,
            resize: "smartcrop",
        }, "auto");
        expect(resizeSmartcrop.path).toContain("/smart/");
    });

    test("classifies password-protected PDF errors cleanly", () => {
        expect(classifyPdfProcessingErrorCode("PDF_PASSWORD_REQUIRED: PDF document is password-protected", 422))
            .toBe("PDF_PASSWORD_REQUIRED");
        expect(classifyPdfProcessingErrorCode("Command Line Error: Incorrect password", 422))
            .toBe("PDF_PASSWORD_REQUIRED");
        expect(classifyPdfProcessingErrorCode("Malformed PDF stream", 422)).toBe("422");
    });

    test("rejects watermark parameters on a non-watermark operation", () => {
        expect(() => buildImageTransformRequest({ text: "ACME" }, "standard"))
            .toThrow(/watermark transform operation/i);
    });

    test("rejects disallowed watermark origins", () => {
        expect(() => assertSupportedImageTransform({ image: "https://example.com/wm.png" }))
            .toThrow(/not allowed/i);
    });

    test("maps 1-based page, dpi, and maxWidth to imgproxy filters and fit-in", () => {
        const request = buildImageTransformRequest({
            page: "2",
            dpi: "150",
            maxWidth: "800",
            format: "webp",
            quality: "82",
        });
        expect(request.path).toBe(
            "/fit-in/800x0/filters:format(webp):quality(82):no_upscale(1):page(1):dpi(150)/",
        );

        expect(() => buildImageTransformRequest({ page: "0" })).toThrow(/page/i);
        expect(() => buildImageTransformRequest({ dpi: "20" })).toThrow(/dpi/i);
        expect(() => buildImageTransformRequest({ maxWidth: "-1" })).toThrow(/maxWidth/i);
    });

    test("parses PDF batch page ranges and enforces max page count", () => {
        expect(parsePdfPagesSpec("1-3, 5, 2", 20)).toEqual([1, 2, 3, 5]);
        expect(() => parsePdfPagesSpec("", 20)).toThrow(/required/i);
        expect(() => parsePdfPagesSpec("4-2", 20)).toThrow(/invalid pdf page range/i);
        expect(() => parsePdfPagesSpec("1-21", 20)).toThrow(/at most 20/i);
    });

    test("snaps widths when SUPACLOUD_IMAGE_TRANSFORM_SNAP_WIDTHS is set and accepts configurable > 64 MiB limit", () => {
        expect(resolveTransformSnapBuckets("320, 640, 1024")).toEqual([320, 640, 1024]);
        expect(snapDimension(400, [320, 640, 1024])).toBe(640);
        expect(snapDimension(2000, [320, 640, 1024])).toBe(1024);

        const prevSnap = process.env.SUPACLOUD_IMAGE_TRANSFORM_SNAP_WIDTHS;
        try {
            process.env.SUPACLOUD_IMAGE_TRANSFORM_SNAP_WIDTHS = "320,640,1024";
            const snapped = buildImageTransformRequest({ maxWidth: 480, format: "webp" });
            expect(snapped.path).toContain("/fit-in/640x0/");
        } finally {
            if (prevSnap === undefined) delete process.env.SUPACLOUD_IMAGE_TRANSFORM_SNAP_WIDTHS;
            else process.env.SUPACLOUD_IMAGE_TRANSFORM_SNAP_WIDTHS = prevSnap;
        }

        expect(resolveImageTransformUrlMaxBytes(String(512 * 1024 * 1024))).toBe(512 * 1024 * 1024);
        expect(resolveImageTransformUrlMaxBytes(String(3 * 1024 * 1024 * 1024))).toBe(256 * 1024 * 1024);
    });

    test("URL-backed media transform helpers send X-SupaCloud-Source-Url and respect AbortSignal", async () => {
        const calls: Array<{ url: string; headers: Headers; hasBody: boolean }> = [];
        const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
            calls.push({
                url: String(input),
                headers: new Headers(init?.headers),
                hasBody: init?.body !== undefined,
            });
            return new Response(new Uint8Array([1, 2, 3]), {
                status: 200,
                headers: { "Content-Type": "image/webp" },
            });
        });
        try {
            const imgRes = await runImageTransformFromUrl(
                { maxWidth: 800, format: "webp" },
                "https://internal.s3.local/big-photo.jpg?sig=1",
                "image/jpeg",
            );
            expect(imgRes.response.status).toBe(200);
            expect(calls[0]?.headers.get("x-supacloud-source-url")).toBe("https://internal.s3.local/big-photo.jpg?sig=1");
            expect(calls[0]?.hasBody).toBe(false);

            const req = buildImageTransformRequest({ format: "webp" });
            const vidRes = await runVideoFrameFromUrl(
                "https://internal.s3.local/movie.mp4?sig=2",
                3.5,
                req,
                "image/webp",
            );
            expect(vidRes.status).toBe(200);
            expect(calls[1]?.url).toContain("/media/video/frame?second=3.5");
            expect(calls[1]?.headers.get("x-supacloud-source-url")).toBe("https://internal.s3.local/movie.mp4?sig=2");

            const aborted = new AbortController();
            aborted.abort();
            fetchSpy.mockImplementationOnce(async (_input, init) => {
                if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
                return new Response("ok");
            });
            await expect(
                runVideoFrameFromUrl("https://internal.s3.local/movie.mp4", 0, req, "image/webp", aborted.signal),
            ).rejects.toThrow();
        } finally {
            fetchSpy.mockRestore();
        }
    });
});
