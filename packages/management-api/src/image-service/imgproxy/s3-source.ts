import { S3Client } from "bun";
import type { ImgproxyConfig } from "./config";

/**
 * A platform S3 object reference (`s3://bucket/key`).
 *
 * This intentionally uses the same S3_ENDPOINT / S3_ACCESS_KEY / S3_SECRET_KEY
 * / S3_REGION / S3_FORCE_PATH_STYLE values as the storage data plane. MinIO and
 * the JuiceFS S3 gateway therefore need no image-service-specific credentials.
 */
export interface S3SourceLocation {
    bucket: string;
    key: string;
}

export interface S3SourceObject {
    bytes?: Uint8Array;
    stream?: ReadableStream<Uint8Array>;
    contentType?: string;
    size?: number;
}

export type S3ObjectReader = (
    location: S3SourceLocation,
    config: ImgproxyConfig,
) => Promise<S3SourceObject | null>;

const BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

export function parseS3Source(url: string): S3SourceLocation {
    if (!url.startsWith("s3://")) {
        throw new Error("Not an s3 source URL");
    }
    const rest = url.slice("s3://".length);
    const separator = rest.indexOf("/");
    if (separator <= 0 || separator === rest.length - 1) {
        throw new Error("S3 source must be s3://bucket/key");
    }
    const bucket = rest.slice(0, separator);
    const key = rest.slice(separator + 1);
    if (key.includes("?") || key.includes("#")) {
        throw new Error("S3 versioned and fragment sources are not supported");
    }
    if (!BUCKET_PATTERN.test(bucket)) {
        throw new Error("Invalid S3 bucket name");
    }
    if (key.length > 1024 || key.includes("\0") || key.includes("\r") || key.includes("\n")) {
        throw new Error("Invalid S3 object key");
    }
    if (key.split("/").some((segment) => segment === ".." || segment === "")) {
        throw new Error("Invalid S3 object key");
    }
    return { bucket, key };
}

export function assertS3SourceAllowed(bucket: string, config: ImgproxyConfig): void {
    if (!config.s3SourcesEnabled || !config.s3Endpoint || !config.s3AccessKeyId || !config.s3SecretAccessKey) {
        throw new Error("S3 sources are not configured");
    }
    if (config.s3AllowedBuckets.length === 0) {
        throw new Error("S3 sources have no allowed buckets");
    }
    if (!config.s3AllowedBuckets.includes("*") && !config.s3AllowedBuckets.includes(bucket)) {
        throw new Error(`S3 bucket is not allowed: ${bucket}`);
    }
}

const clients = new Map<string, S3Client>();

function clientFor(bucket: string, config: ImgproxyConfig): S3Client {
    const cacheKey = `${config.s3Endpoint}\0${config.s3Region}\0${bucket}\0${config.s3VirtualHostedStyle}\0${config.s3AccessKeyId}`;
    const cached = clients.get(cacheKey);
    if (cached) return cached;
    const client = new S3Client({
        endpoint: config.s3Endpoint,
        region: config.s3Region,
        bucket,
        accessKeyId: config.s3AccessKeyId,
        secretAccessKey: config.s3SecretAccessKey,
        sessionToken: config.s3SessionToken,
        virtualHostedStyle: config.s3VirtualHostedStyle,
    });
    clients.set(cacheKey, client);
    return client;
}

export const readS3Object: S3ObjectReader = async (location, config) => {
    const file = clientFor(location.bucket, config).file(location.key);
    if (!(await file.exists())) return null;
    // S3File.type is a local Blob default; stat().type carries the stored
    // Content-Type for S3-compatible backends.
    const metadata = await file.stat();
    if (typeof file.stream === "function") {
        return {
            stream: file.stream(),
            contentType: metadata.type || undefined,
            size: metadata.size,
        };
    }
    const bytes = new Uint8Array(await file.arrayBuffer());
    return {
        bytes,
        contentType: metadata.type || undefined,
        size: bytes.byteLength,
    };
};

export function resetS3SourceClientsForTests(): void {
    clients.clear();
}
