import { describe, expect, test } from "bun:test";
import {
    assertSupportedImageTransform,
    buildImageTransformRequest,
    ImageTransformRequestError,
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

    test("format=origin degrades to the negotiated default instead of failing", () => {
        const request = buildImageTransformRequest({ format: "origin" });
        expect(request.path).toContain("format(webp)");
    });

    test("rejects gif output that the native engine cannot encode", () => {
        expect(() => buildImageTransformRequest({ format: "gif" }))
            .toThrow(/unsupported image format: gif/i);
    });

    test("rejects watermark parameters on a non-watermark operation", () => {
        expect(() => buildImageTransformRequest({ text: "ACME" }, "standard"))
            .toThrow(/watermark transform operation/i);
    });

    test("rejects disallowed watermark origins", () => {
        expect(() => assertSupportedImageTransform({ image: "https://example.com/wm.png" }))
            .toThrow(/not allowed/i);
    });
});
