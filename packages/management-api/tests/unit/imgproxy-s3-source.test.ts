import { afterAll, describe, expect, test } from "bun:test";
import { getImgproxyConfig, resetImgproxyConfigCache } from "../../src/image-service/imgproxy/config";
import { handleImgproxyRequest } from "../../src/image-service/imgproxy/handler";
import { signPath } from "../../src/image-service/imgproxy/signature";
import {
    assertS3SourceAllowed,
    parseS3Source,
    resetS3SourceClientsForTests,
} from "../../src/image-service/imgproxy/s3-source";

const TEST_KEY = "736563726574";
const TEST_SALT = "68656C6C6F";
const keyBytes = Buffer.from(TEST_KEY, "hex");
const saltBytes = Buffer.from(TEST_SALT, "hex");
const originalEnv = { ...process.env };

function configure(overrides: Record<string, string | undefined> = {}): void {
    for (const key of Object.keys(process.env)) {
        if (key.startsWith("IMGPROXY_") || key.startsWith("S3_")) delete process.env[key];
    }
    process.env["IMGPROXY_KEY"] = TEST_KEY;
    process.env["IMGPROXY_SALT"] = TEST_SALT;
    for (const [key, value] of Object.entries(overrides)) {
        if (value !== undefined) process.env[key] = value;
    }
    resetImgproxyConfigCache();
    resetS3SourceClientsForTests();
}

function signed(path: string): string {
    return `/${signPath(path, keyBytes, saltBytes)}${path}`;
}

function call(path: string): Promise<Response> {
    const url = new URL(`http://image.local${path}`);
    return handleImgproxyRequest(new Request(url), url);
}

afterAll(() => {
    for (const key of Object.keys(process.env)) {
        if (key.startsWith("IMGPROXY_") || key.startsWith("S3_")) delete process.env[key];
    }
    for (const [key, value] of Object.entries(originalEnv)) {
        if ((key.startsWith("IMGPROXY_") || key.startsWith("S3_")) && value !== undefined) {
            process.env[key] = value;
        }
    }
    resetImgproxyConfigCache();
    resetS3SourceClientsForTests();
});

describe("S3 source parsing", () => {
    test("accepts bucket/key and rejects malformed references", () => {
        expect(parseS3Source("s3://supabase-storage/tenant/file.png")).toEqual({
            bucket: "supabase-storage",
            key: "tenant/file.png",
        });
        expect(() => parseS3Source("s3://bucket-a/a/b/c.jpg?versionId=1")).toThrow();
        expect(() => parseS3Source("s3://bucket")).toThrow();
        expect(() => parseS3Source("s3:///key.png")).toThrow();
        expect(() => parseS3Source("s3://bucket/")).toThrow();
        expect(() => parseS3Source("s3://bucket/a/../b.png")).toThrow();
        expect(() => parseS3Source("s3://UPPER/key.png")).toThrow();
    });

    test("enforces the configured bucket allowlist", () => {
        configure({
            S3_ENDPOINT: "http://127.0.0.1:9000",
            S3_ACCESS_KEY: "key",
            S3_SECRET_KEY: "secret",
            IMGPROXY_S3_ALLOWED_BUCKETS: "bucket-a, bucket-b",
        });
        const config = getImgproxyConfig();
        expect(() => assertS3SourceAllowed("bucket-a", config)).not.toThrow();
        expect(() => assertS3SourceAllowed("bucket-c", config)).toThrow("not allowed");

        configure({
            S3_ENDPOINT: "http://127.0.0.1:9000",
            S3_ACCESS_KEY: "key",
            S3_SECRET_KEY: "secret",
            IMGPROXY_S3_ALLOWED_BUCKETS: "*",
        });
        expect(() => assertS3SourceAllowed("any-bucket", getImgproxyConfig())).not.toThrow();
    });

    test("is disabled without endpoint, credentials or buckets", () => {
        configure({ IMGPROXY_S3_ALLOWED_BUCKETS: "*" });
        expect(() => assertS3SourceAllowed("bucket-a", getImgproxyConfig())).toThrow("not configured");
    });
});

describe("S3 source request handling", () => {
    test("rejects a non-allowlisted bucket before touching S3", async () => {
        configure({
            S3_ENDPOINT: "http://127.0.0.1:9000",
            S3_ACCESS_KEY: "key",
            S3_SECRET_KEY: "secret",
            IMGPROXY_S3_ALLOWED_BUCKETS: "allowed",
        });
        const response = await call(signed("/rs:fit:10:10/plain/s3://other/file.png"));
        expect(response.status).toBe(403);
    });

    test("rejects S3 sources when the integration is disabled", async () => {
        configure({
            IMGPROXY_S3_ENABLED: "false",
            S3_ENDPOINT: "http://127.0.0.1:9000",
            S3_ACCESS_KEY: "key",
            S3_SECRET_KEY: "secret",
            IMGPROXY_S3_ALLOWED_BUCKETS: "*",
        });
        const response = await call(signed("/rs:fit:10:10/plain/s3://other/file.png"));
        expect(response.status).toBe(403);
    });

    test("rejects malformed S3 references with 400", async () => {
        configure({
            S3_ENDPOINT: "http://127.0.0.1:9000",
            S3_ACCESS_KEY: "key",
            S3_SECRET_KEY: "secret",
            IMGPROXY_S3_ALLOWED_BUCKETS: "*",
        });
        const response = await call(signed("/rs:fit:10:10/plain/s3://bucket"));
        expect(response.status).toBe(400);
    });
});
