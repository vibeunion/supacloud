import { existsSync, openAsBlob, readFileSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import { Type } from "typebox";
import { decodedSchema, optional, stringEnum, withDescription } from "../schema";
import type { HttpResult, HttpTransport } from "../transports/http";
import { registerTool, type ToolServer } from "../tool-server";
import {
    releaseControlFailure,
    releaseControlMutationFailure,
    releaseControlSuccess,
    type ReleaseControlToolResponse,
} from "./release-control-response";

type StorageAction =
    | "status"
    | "list_buckets"
    | "get_bucket"
    | "create_bucket"
    | "update_bucket"
    | "delete_bucket"
    | "limits_get"
    | "limits_set"
    | "config_get"
    | "config_set"
    | "config_probe"
    | "config_adoption_plan"
    | "config_adopt"
    | "list_files"
    | "upload_base64"
    | "delete_file"
    | "upload"
    | "upload_file";

const MAX_BUCKET_ID_LENGTH = 100;
const MAX_MIME_TYPE_COUNT = 100;
const MAX_MIME_TYPE_LENGTH = 255;
const DEFAULT_UPLOAD_TIMEOUT_MS = 36 * 60_000;
const PROJECT_REF_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const STORAGE_CONFIG_REF_PATTERN = /^[A-Za-z0-9_-]{1,20}$/;
const BUCKET_ID_PATTERN = new RegExp(`^(?!\\.+$)[A-Za-z0-9._-]{1,${MAX_BUCKET_ID_LENGTH}}$`);
const PHYSICAL_S3_BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const S3_REGION_PATTERN = /^[a-z0-9-]+$/;
const MIME_TYPE_PATTERN = /^(?=\S)(?=.*\S$)[^\u0000-\u001f\u007f]+$/;
const BUCKET_REVISION_PATTERN = /^[0-9]{1,20}$/;
const STORAGE_CONFIG_REVISION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const COMBINED_EXPECTED_REVISION_PATTERN = /^(?:absent|[0-9]{1,20}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const ENV_VAR_NAME_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

const UPLOAD_ARGUMENTS = new Set([
    "action",
    "ref",
    "bucket",
    "file_path",
    "file",
    "path",
    "filename",
    "mime_type",
    "timeout_ms",
]);

const STORAGE_CONFIG_WRITE_ARGUMENTS = new Set([
    "action",
    "ref",
    "endpoint",
    "region",
    "s3_bucket",
    "bucket",
    "prefix",
    "virtual_hosted_style",
    "enabled",
    "access_key_id",
    "secret_access_key",
    "session_token",
    "access_key_id_env",
    "secret_access_key_env",
    "session_token_env",
    "from_env",
    "expected_revision",
    "expected_fingerprint",
]);

const ACTION_ARGUMENTS: Record<StorageAction, ReadonlySet<string>> = {
    status: new Set(["action"]),
    list_buckets: new Set(["action", "ref"]),
    get_bucket: new Set(["action", "ref", "bucket"]),
    create_bucket: new Set(["action", "ref", "bucket", "public", "file_size_limit", "allowed_mime_types"]),
    update_bucket: new Set(["action", "ref", "bucket", "expected_revision", "public", "file_size_limit", "allowed_mime_types"]),
    delete_bucket: new Set(["action", "ref", "bucket", "expected_revision", "require_empty"]),
    limits_get: new Set(["action", "ref"]),
    limits_set: new Set(["action", "ref", "file_size_limit", "reset"]),
    config_get: new Set(["action", "ref"]),
    config_set: STORAGE_CONFIG_WRITE_ARGUMENTS,
    config_probe: new Set(["action", "ref"]),
    config_adoption_plan: new Set(["action", "ref"]),
    config_adopt: STORAGE_CONFIG_WRITE_ARGUMENTS,
    list_files: new Set(["action", "ref", "bucket"]),
    upload_base64: new Set(["action", "ref", "bucket", "filename", "base64_content", "mime_type"]),
    delete_file: new Set(["action", "ref", "bucket", "filename"]),
    upload: UPLOAD_ARGUMENTS,
    upload_file: UPLOAD_ARGUMENTS,
};

function normalizedMimeTypes(candidate: unknown): unknown {
    return Array.isArray(candidate)
        ? candidate.map((mimeType) => typeof mimeType === "string" ? mimeType.trim() : mimeType)
        : candidate;
}

function parseAllowedMimeTypes(input: string | string[]): unknown {
    if (Array.isArray(input)) return normalizedMimeTypes(input);
    const trimmed = input.trim();
    if (!trimmed) return [];
    if (!trimmed.startsWith("[")) {
        return normalizedMimeTypes(trimmed.split(","));
    }
    try {
        return normalizedMimeTypes(JSON.parse(trimmed));
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new Error("Invalid allowed_mime_types JSON array");
    }
}

const allowedMimeTypesSchema = Type.Optional(decodedSchema(
    Type.Union([Type.String(), Type.Array(Type.String())]),
    Type.Array(Type.String({
        minLength: 1,
        maxLength: MAX_MIME_TYPE_LENGTH,
        pattern: MIME_TYPE_PATTERN.source,
    }), { maxItems: MAX_MIME_TYPE_COUNT }),
    parseAllowedMimeTypes,
));
export function parseStorageByteSize(value: unknown): number | null {
    if (value === null || value === undefined || value === "") return null;
    if (typeof value === "number") {
        return Number.isSafeInteger(value) && value > 0 ? value : null;
    }
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
        const numeric = Number(trimmed);
        return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : null;
    }
    const match = trimmed.match(/^(\d+(?:\.\d+)?)\s*(b|bytes?|kb|kib|mb|mib|gb|gib|tb|tib)$/i);
    if (!match) return null;
    const amount = Number.parseFloat(match[1]!);
    if (!Number.isFinite(amount) || amount <= 0) return null;
    const unit = match[2]!.toLowerCase();
    const multiplier =
        unit === "kb" || unit === "kib"
            ? 1024
            : unit === "mb" || unit === "mib"
                ? 1024 ** 2
                : unit === "gb" || unit === "gib"
                    ? 1024 ** 3
                    : unit === "tb" || unit === "tib"
                        ? 1024 ** 4
                        : 1;
    const bytes = Math.floor(amount * multiplier);
    return Number.isFinite(bytes) && bytes > 0 && bytes <= Number.MAX_SAFE_INTEGER ? bytes : null;
}

function decodeFileSizeLimitInput(input: number | string): number {
    const parsed = parseStorageByteSize(input);
    if (parsed === null) {
        throw new Error("Invalid file_size_limit: expected a positive safe integer in bytes or size string such as 500MiB or 1GiB");
    }
    return parsed;
}

const fileSizeLimitSchema = Type.Optional(decodedSchema(
    Type.Union([
        Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
        Type.String(),
    ]),
    Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
    decodeFileSizeLimitInput,
));

function requiredText(args: Record<string, unknown>, field: string): string {
    const text = args[field];
    if (typeof text !== "string" || !text.trim()) {
        throw new Error(`'${field}' required for '${String(args.action)}'`);
    }
    return text.trim();
}

function validBucketId(bucket: string): boolean {
    return BUCKET_ID_PATTERN.test(bucket);
}

function requiredProjectRef(args: Record<string, unknown>): string {
    const ref = requiredText(args, "ref");
    if (!PROJECT_REF_PATTERN.test(ref)) throw new Error("'ref' is invalid for Storage buckets");
    return ref;
}

function requiredStorageConfigRef(args: Record<string, unknown>): string {
    const ref = requiredText(args, "ref");
    if (!STORAGE_CONFIG_REF_PATTERN.test(ref)) {
        throw new Error("'ref' is invalid for project-scoped S3 storage configuration");
    }
    return ref;
}

function requiredBucketId(args: Record<string, unknown>): string {
    const bucket = requiredText(args, "bucket");
    if (!validBucketId(bucket)) throw new Error("'bucket' is invalid for Storage buckets");
    return bucket;
}

function requiredBucketRevision(args: Record<string, unknown>): string {
    const revision = requiredText(args, "expected_revision");
    if (!BUCKET_REVISION_PATTERN.test(revision)) throw new Error("'expected_revision' is invalid for Storage buckets");
    return revision;
}

function assertEmptyBucketDeletion(args: Record<string, unknown>): void {
    if (args.require_empty !== true) throw new Error("'require_empty=true' required for 'delete_bucket'");
}

function assertActionArguments(action: StorageAction, args: Record<string, unknown>): void {
    const allowedArguments = ACTION_ARGUMENTS[action];
    if (!allowedArguments) throw new Error(`Unsupported Storage action '${action}'`);
    const unsupported = Object.keys(args).filter((field) => !allowedArguments.has(field));
    if (unsupported.length > 0) throw new Error(`'${unsupported[0]}' is not supported for '${action}'`);
}

function storageBucketPath(ref: string, bucket?: string): string {
    if (!PROJECT_REF_PATTERN.test(ref)) throw new Error("'ref' is invalid for Storage buckets");
    if (bucket !== undefined && !validBucketId(bucket)) {
        throw new Error("'bucket' is invalid for Storage buckets");
    }
    const root = `/v1/projects/${encodeURIComponent(ref)}/storage/buckets`;
    return bucket === undefined ? root : `${root}/${encodeURIComponent(bucket)}`;
}

function storageConfigPath(ref: string, suffix = ""): string {
    if (!STORAGE_CONFIG_REF_PATTERN.test(ref)) {
        throw new Error("'ref' is invalid for project-scoped S3 storage configuration");
    }
    return `/v1/projects/${encodeURIComponent(ref)}/storage/config${suffix}`;
}

function bucketRecord(candidate: unknown): Record<string, unknown> | null {
    return candidate && typeof candidate === "object" && !Array.isArray(candidate)
        ? candidate as Record<string, unknown>
        : null;
}

type SafeBucket = {
    id: string;
    name: string;
    public: boolean;
    file_size_limit: number | null;
    allowed_mime_types: string[] | null;
    revision: string | null;
};

type SafePlatformStorageConfig = {
    backend: "platform";
    configured: false;
};

type SafeS3StorageConfig = {
    backend: "s3";
    configured: true;
    revision: string;
    endpoint: string;
    region: string;
    bucket: string;
    prefix: string;
    virtualHostedStyle: boolean;
    enabled: boolean;
    credentialsConfigured: true;
};

type SafeStorageConfigSummary = SafePlatformStorageConfig | SafeS3StorageConfig;

type SafeStorageAdoptionPlan = {
    buckets: number;
    objects: number;
    fingerprint: string;
};

function safeS3StorageSummary(candidate: unknown): SafeS3StorageConfig | null {
    const raw = bucketRecord(candidate);
    if (!raw
        || raw.backend !== "s3"
        || raw.configured !== true
        || typeof raw.revision !== "string"
        || !STORAGE_CONFIG_REVISION_UUID_PATTERN.test(raw.revision)
        || typeof raw.endpoint !== "string"
        || !raw.endpoint
        || typeof raw.region !== "string"
        || !S3_REGION_PATTERN.test(raw.region)
        || typeof raw.bucket !== "string"
        || !PHYSICAL_S3_BUCKET_PATTERN.test(raw.bucket)
        || typeof raw.prefix !== "string"
        || typeof raw.virtualHostedStyle !== "boolean"
        || typeof raw.enabled !== "boolean"
        || raw.credentialsConfigured !== true) {
        return null;
    }
    return {
        backend: "s3",
        configured: true,
        revision: raw.revision,
        endpoint: raw.endpoint,
        region: raw.region,
        bucket: raw.bucket,
        prefix: raw.prefix,
        virtualHostedStyle: raw.virtualHostedStyle,
        enabled: raw.enabled,
        credentialsConfigured: true,
    };
}

function safeStorageConfigSummary(candidate: unknown): SafeStorageConfigSummary | null {
    const raw = bucketRecord(candidate);
    if (!raw) return null;
    if (raw.backend === "platform" && raw.configured === false) {
        return { backend: "platform", configured: false };
    }
    return safeS3StorageSummary(candidate);
}

function safeStorageAdoptionPlan(candidate: unknown): SafeStorageAdoptionPlan | null {
    const raw = bucketRecord(candidate);
    if (!raw
        || typeof raw.buckets !== "number"
        || !Number.isSafeInteger(raw.buckets)
        || raw.buckets < 0
        || typeof raw.objects !== "number"
        || !Number.isSafeInteger(raw.objects)
        || raw.objects < 0
        || typeof raw.fingerprint !== "string"
        || !raw.fingerprint.trim()) {
        return null;
    }
    return {
        buckets: raw.buckets,
        objects: raw.objects,
        fingerprint: raw.fingerprint,
    };
}

function readEnvSecretValue(envNameCandidate: unknown, fieldLabel: string, env: NodeJS.ProcessEnv): string {
    if (typeof envNameCandidate !== "string" || !ENV_VAR_NAME_PATTERN.test(envNameCandidate.trim())) {
        throw new Error(`'${fieldLabel}' must be a valid uppercase environment variable name`);
    }
    const varName = envNameCandidate.trim();
    const val = env[varName];
    if (typeof val !== "string" || !val.trim() || /^\*+$/.test(val.trim())) {
        throw new Error(`Environment variable '${varName}' required for project S3 credentials is missing or masked`);
    }
    return val.trim();
}

function parseS3ConfigWriteSettings(
    args: Record<string, unknown>,
    env: NodeJS.ProcessEnv,
): {
    endpoint: string;
    region: string;
    bucket: string;
    prefix: string;
    normalizedExpectedPrefix: string;
    virtualHostedStyle: boolean;
    enabled: boolean;
    accessKeyId: string;
    secretAccessKey: string;
    sessionToken?: string;
} {
    const rawEndpoint = requiredText(args, "endpoint");
    let parsedUrl: URL;
    try {
        parsedUrl = new URL(rawEndpoint);
    } catch {
        throw new Error("'endpoint' must be an exact HTTP/HTTPS origin URL (e.g. https://s3.us-east-1.amazonaws.com)");
    }
    if (!["https:", "http:"].includes(parsedUrl.protocol)
        || parsedUrl.username
        || parsedUrl.password
        || parsedUrl.search
        || parsedUrl.hash
        || parsedUrl.pathname !== "/"
        || rawEndpoint.includes("\\")) {
        throw new Error("'endpoint' must be an exact origin without path, query, fragment, or credentials");
    }
    const region = requiredText(args, "region");
    if (!S3_REGION_PATTERN.test(region)) {
        throw new Error("'region' must match ^[a-z0-9-]+$ (lowercase S3 region identifier)");
    }
    const rawPhysicalBucket = args.s3_bucket !== undefined ? args.s3_bucket : args.bucket;
    if (typeof rawPhysicalBucket !== "string" || !rawPhysicalBucket.trim()) {
        throw new Error("'s3_bucket' (or '--bucket') is required for project S3 storage configuration");
    }
    const physicalBucket = rawPhysicalBucket.trim();
    if (!PHYSICAL_S3_BUCKET_PATTERN.test(physicalBucket)
        || physicalBucket.includes("..")
        || /^\d+\.\d+\.\d+\.\d+$/.test(physicalBucket)) {
        throw new Error("'s3_bucket' must be a valid physical S3 bucket name (3-63 lowercase chars, digits, dots, or hyphens)");
    }
    const rawPrefix = args.prefix === undefined ? "" : String(args.prefix);
    if (rawPrefix.startsWith("/") || rawPrefix.includes("\\")) {
        throw new Error("'prefix' must be a relative object key prefix without leading '/'");
    }
    const trimmedPrefix = rawPrefix.endsWith("/") ? rawPrefix.slice(0, -1) : rawPrefix;
    if (trimmedPrefix && trimmedPrefix.split("/").some((segment) => !segment || segment === "." || segment === "..")) {
        throw new Error("'prefix' contains an invalid path segment");
    }
    const virtualHostedStyle = args.virtual_hosted_style === true;
    const enabled = args.enabled === undefined ? true : Boolean(args.enabled);

    let accessKeyId: string | undefined;
    let secretAccessKey: string | undefined;
    let sessionToken: string | undefined;

    if (args.access_key_id_env !== undefined) {
        accessKeyId = readEnvSecretValue(args.access_key_id_env, "access_key_id_env", env);
    } else if (typeof args.access_key_id === "string" && args.access_key_id.trim()) {
        accessKeyId = args.access_key_id.trim();
    } else if (args.from_env === true) {
        const candidate = env.S3_ACCESS_KEY_ID?.trim() || env.AWS_ACCESS_KEY_ID?.trim();
        if (candidate) accessKeyId = candidate;
    }

    if (args.secret_access_key_env !== undefined) {
        secretAccessKey = readEnvSecretValue(args.secret_access_key_env, "secret_access_key_env", env);
    } else if (typeof args.secret_access_key === "string" && args.secret_access_key.trim()) {
        secretAccessKey = args.secret_access_key.trim();
    } else if (args.from_env === true) {
        const candidate = env.S3_SECRET_ACCESS_KEY?.trim() || env.AWS_SECRET_ACCESS_KEY?.trim();
        if (candidate) secretAccessKey = candidate;
    }

    if (args.session_token_env !== undefined) {
        sessionToken = readEnvSecretValue(args.session_token_env, "session_token_env", env);
    } else if (typeof args.session_token === "string" && args.session_token.trim()) {
        sessionToken = args.session_token.trim();
    } else if (args.from_env === true) {
        const candidate = env.S3_SESSION_TOKEN?.trim() || env.AWS_SESSION_TOKEN?.trim();
        if (candidate) sessionToken = candidate;
    }

    if (!accessKeyId || /^\*+$/.test(accessKeyId)) {
        throw new Error("S3 access key ID is required (pass --access_key_id_env <VAR>, --from_env, or --access_key_id)");
    }
    if (!secretAccessKey || /^\*+$/.test(secretAccessKey)) {
        throw new Error("S3 secret access key is required (pass --secret_access_key_env <VAR>, --from_env, or --secret_access_key)");
    }

    return {
        endpoint: parsedUrl.origin,
        region,
        bucket: physicalBucket,
        prefix: trimmedPrefix,
        normalizedExpectedPrefix: trimmedPrefix ? `${trimmedPrefix}/` : "",
        virtualHostedStyle,
        enabled,
        accessKeyId,
        secretAccessKey,
        ...(sessionToken ? { sessionToken } : {}),
    };
}

function parseExpectedStorageConfigRevision(rawRevision: unknown, action: string): string | null {
    if (typeof rawRevision !== "string" || !rawRevision.trim()) {
        throw new Error(`'expected_revision' ('absent' or <uuid>) is required for '${action}'`);
    }
    const trimmed = rawRevision.trim();
    if (trimmed === "absent") return null;
    if (!STORAGE_CONFIG_REVISION_UUID_PATTERN.test(trimmed)) {
        throw new Error(`'expected_revision' for '${action}' must be 'absent' or a storage config revision UUID`);
    }
    return trimmed;
}

async function getStorageConfig(
    http: HttpTransport,
    args: Record<string, unknown>,
): Promise<ReleaseControlToolResponse> {
    const ref = requiredStorageConfigRef(args);
    const response = await http.get(storageConfigPath(ref));
    if (!response.ok) {
        return releaseControlFailure(
            "storage.config_get",
            "HTTP_ERROR",
            response.transportError ? null : response.status,
        );
    }
    const summary = safeStorageConfigSummary(response.data);
    if (!summary) {
        return releaseControlFailure("storage.config_get", "INVALID_RESPONSE", response.status);
    }
    return releaseControlSuccess("storage.config_get", {
        project_ref: ref,
        config: summary,
    });
}

async function setStorageConfig(
    http: HttpTransport,
    args: Record<string, unknown>,
    env: NodeJS.ProcessEnv,
): Promise<ReleaseControlToolResponse> {
    const ref = requiredStorageConfigRef(args);
    const expectedRevision = parseExpectedStorageConfigRevision(args.expected_revision, "config_set");
    const parsed = parseS3ConfigWriteSettings(args, env);
    const requestSettings: Record<string, unknown> = {
        endpoint: parsed.endpoint,
        region: parsed.region,
        bucket: parsed.bucket,
        prefix: parsed.prefix,
        virtualHostedStyle: parsed.virtualHostedStyle,
        enabled: parsed.enabled,
        accessKeyId: parsed.accessKeyId,
        secretAccessKey: parsed.secretAccessKey,
        ...(parsed.sessionToken ? { sessionToken: parsed.sessionToken } : {}),
    };

    const mutation = await http.putReleaseMutation(storageConfigPath(ref), {
        settings: requestSettings,
        expected_revision: expectedRevision,
    });
    if (!mutation.ok) {
        return releaseControlMutationFailure("storage.config_set", mutation, { project_ref: ref });
    }
    const updated = safeS3StorageSummary(mutation.data);
    if (!updated || (expectedRevision !== null && updated.revision === expectedRevision)) {
        return releaseControlFailure("storage.config_set", "OUTCOME_UNKNOWN", mutation.status, { project_ref: ref });
    }

    const readback = await http.get(storageConfigPath(ref));
    const confirmed = readback.ok ? safeS3StorageSummary(readback.data) : null;
    if (!confirmed
        || confirmed.revision !== updated.revision
        || confirmed.endpoint !== parsed.endpoint
        || confirmed.region !== parsed.region
        || confirmed.bucket !== parsed.bucket
        || confirmed.prefix !== parsed.normalizedExpectedPrefix
        || confirmed.virtualHostedStyle !== parsed.virtualHostedStyle
        || confirmed.enabled !== parsed.enabled) {
        return releaseControlFailure(
            "storage.config_set",
            "OUTCOME_UNKNOWN",
            readback.transportError ? null : readback.status,
            { project_ref: ref },
        );
    }

    return releaseControlSuccess("storage.config_set", {
        project_ref: ref,
        previous_revision: expectedRevision,
        new_revision: confirmed.revision,
        config: confirmed,
    });
}

async function probeStorageConfig(
    http: HttpTransport,
    args: Record<string, unknown>,
): Promise<ReleaseControlToolResponse> {
    const ref = requiredStorageConfigRef(args);
    const response = await http.post(storageConfigPath(ref, "/probe"));
    if (!response.ok) {
        return releaseControlFailure(
            "storage.config_probe",
            "HTTP_ERROR",
            response.transportError ? null : response.status,
            { project_ref: ref },
        );
    }
    const raw = bucketRecord(response.data);
    if (!raw
        || raw.backend !== "s3"
        || typeof raw.reachable !== "boolean"
        || typeof raw.listable !== "boolean"
        || raw.writable !== "not_tested") {
        return releaseControlFailure("storage.config_probe", "INVALID_RESPONSE", response.status, { project_ref: ref });
    }
    const probe = {
        backend: "s3" as const,
        reachable: raw.reachable,
        listable: raw.listable,
        writable: "not_tested" as const,
    };
    if (!probe.reachable || !probe.listable) {
        return {
            isError: true,
            content: [{
                type: "text",
                text: JSON.stringify({
                    ok: false,
                    operation: "storage.config_probe",
                    project_ref: ref,
                    probe,
                }, null, 2),
            }],
        };
    }
    return releaseControlSuccess("storage.config_probe", {
        project_ref: ref,
        probe,
    });
}

async function getStorageAdoptionPlan(
    http: HttpTransport,
    args: Record<string, unknown>,
): Promise<ReleaseControlToolResponse> {
    const ref = requiredStorageConfigRef(args);
    const response = await http.get(storageConfigPath(ref, "/adoption-plan"));
    if (!response.ok) {
        return releaseControlFailure(
            "storage.config_adoption_plan",
            "HTTP_ERROR",
            response.transportError ? null : response.status,
            { project_ref: ref },
        );
    }
    const plan = safeStorageAdoptionPlan(response.data);
    if (!plan) {
        return releaseControlFailure("storage.config_adoption_plan", "INVALID_RESPONSE", response.status, {
            project_ref: ref,
        });
    }
    return releaseControlSuccess("storage.config_adoption_plan", {
        project_ref: ref,
        plan,
    });
}

async function adoptStorageConfig(
    http: HttpTransport,
    args: Record<string, unknown>,
    env: NodeJS.ProcessEnv,
): Promise<ReleaseControlToolResponse> {
    const ref = requiredStorageConfigRef(args);
    if (args.expected_revision !== undefined && args.expected_revision !== "absent") {
        throw new Error("'config_adopt' only applies to unbound projects (expected_revision must be omitted or 'absent')");
    }
    const expectedFingerprint = typeof args.expected_fingerprint === "string" && args.expected_fingerprint.trim()
        ? args.expected_fingerprint.trim()
        : undefined;
    const parsed = parseS3ConfigWriteSettings(args, env);

    if (expectedFingerprint !== undefined) {
        const prePlanRes = await http.get(storageConfigPath(ref, "/adoption-plan"));
        if (!prePlanRes.ok) {
            return releaseControlFailure(
                "storage.config_adopt",
                "HTTP_ERROR",
                prePlanRes.transportError ? null : prePlanRes.status,
                { project_ref: ref },
            );
        }
        const prePlan = safeStorageAdoptionPlan(prePlanRes.data);
        if (!prePlan) {
            return releaseControlFailure("storage.config_adopt", "INVALID_RESPONSE", prePlanRes.status, {
                project_ref: ref,
            });
        }
        if (prePlan.fingerprint !== expectedFingerprint) {
            return releaseControlFailure("storage.config_adopt", "MUTATION_NOT_SUCCEEDED", 409, {
                project_ref: ref,
                expected_fingerprint: expectedFingerprint,
                actual_fingerprint: prePlan.fingerprint,
            });
        }
    }

    const requestSettings: Record<string, unknown> = {
        endpoint: parsed.endpoint,
        region: parsed.region,
        bucket: parsed.bucket,
        prefix: parsed.prefix,
        virtualHostedStyle: parsed.virtualHostedStyle,
        enabled: parsed.enabled,
        accessKeyId: parsed.accessKeyId,
        secretAccessKey: parsed.secretAccessKey,
        ...(parsed.sessionToken ? { sessionToken: parsed.sessionToken } : {}),
    };

    const mutation = await http.postReleaseMutation(storageConfigPath(ref, "/adopt"), {
        settings: requestSettings,
        expected_revision: null,
    });
    if (!mutation.ok) {
        return releaseControlMutationFailure("storage.config_adopt", mutation, { project_ref: ref });
    }
    const adoptedConfig = safeS3StorageSummary(mutation.data);
    const adoptedStats = bucketRecord(mutation.data) ? safeStorageAdoptionPlan(bucketRecord(mutation.data)?.adopted) : null;
    if (!adoptedConfig || !adoptedStats || (expectedFingerprint !== undefined && adoptedStats.fingerprint !== expectedFingerprint)) {
        return releaseControlFailure("storage.config_adopt", "OUTCOME_UNKNOWN", mutation.status, { project_ref: ref });
    }

    const readback = await http.get(storageConfigPath(ref));
    const confirmed = readback.ok ? safeS3StorageSummary(readback.data) : null;
    if (!confirmed
        || confirmed.revision !== adoptedConfig.revision
        || confirmed.endpoint !== parsed.endpoint
        || confirmed.region !== parsed.region
        || confirmed.bucket !== parsed.bucket
        || confirmed.prefix !== parsed.normalizedExpectedPrefix) {
        return releaseControlFailure(
            "storage.config_adopt",
            "OUTCOME_UNKNOWN",
            readback.transportError ? null : readback.status,
            { project_ref: ref },
        );
    }

    return releaseControlSuccess("storage.config_adopt", {
        project_ref: ref,
        new_revision: confirmed.revision,
        config: confirmed,
        adopted: adoptedStats,
    });
}

function isFileSizeLimit(candidate: unknown): candidate is number | null {
    return candidate === null
        || (typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0);
}

function assertBucketSettings(args: Record<string, unknown>): void {
    if (args.file_size_limit !== undefined
        && (args.file_size_limit === null || !isFileSizeLimit(args.file_size_limit))) {
        throw new Error("'file_size_limit' must be a positive safe integer");
    }
    if (args.allowed_mime_types !== undefined
        && (args.allowed_mime_types === null || !isAllowedMimeTypes(args.allowed_mime_types))) {
        throw new Error("'allowed_mime_types' is invalid");
    }
}

function isAllowedMimeTypes(candidate: unknown): candidate is string[] | null {
    return candidate === null
        || (Array.isArray(candidate) && candidate.length <= MAX_MIME_TYPE_COUNT
            && candidate.every((mimeType) => typeof mimeType === "string"
                && mimeType.length <= MAX_MIME_TYPE_LENGTH && MIME_TYPE_PATTERN.test(mimeType)));
}

function isBucketRevision(candidate: unknown): candidate is string | null {
    return candidate === null
        || (typeof candidate === "string" && BUCKET_REVISION_PATTERN.test(candidate));
}

function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) return "—";
    if (bytes === 0) return "0 B";
    const units = ["B", "KB", "MB", "GB", "TB", "PB"];
    let value = bytes;
    let index = 0;
    while (value >= 1024 && index < units.length - 1) {
        value /= 1024;
        index += 1;
    }
    const formatted = index === 0 ? String(value) : (value >= 100 ? value.toFixed(0) : value.toFixed(1));
    return `${formatted} ${units[index]}`;
}

function safeBucket(candidate: unknown, expectedBucket?: string): SafeBucket | null {
    const bucket = bucketRecord(candidate);
    if (bucket === null || typeof bucket.id !== "string" || !validBucketId(bucket.id)
        || typeof bucket.name !== "string" || !validBucketId(bucket.name)
        || typeof bucket.public !== "boolean" || !isFileSizeLimit(bucket.file_size_limit)
        || !isAllowedMimeTypes(bucket.allowed_mime_types)
        || !isBucketRevision(bucket.revision)
        || (expectedBucket !== undefined && bucket.id !== expectedBucket && bucket.name !== expectedBucket)) {
        return null;
    }
    return {
        id: bucket.id,
        name: bucket.name,
        public: bucket.public,
        file_size_limit: bucket.file_size_limit,
        allowed_mime_types: bucket.allowed_mime_types === null ? null : [...bucket.allowed_mime_types],
        revision: bucket.revision,
    };
}

function safeExactBucket(candidate: unknown, expectedBucket: string): SafeBucket | null {
    const bucket = safeBucket(candidate);
    return bucket?.id === expectedBucket ? bucket : null;
}

function safeBucketList(candidate: unknown): SafeBucket[] | null {
    if (!Array.isArray(candidate)) return null;
    const buckets = candidate.map((bucket) => safeBucket(bucket));
    if (buckets.some((bucket) => bucket === null)) return null;
    const safeBuckets = buckets as SafeBucket[];
    const ids = safeBuckets.map((bucket) => bucket.id);
    const names = safeBuckets.map((bucket) => bucket.name);
    return new Set(ids).size === ids.length && new Set(names).size === names.length
        ? safeBuckets
        : null;
}

function safeCreatedBucketReceipt(
    candidate: unknown,
    expectedBucket: string,
    request: Record<string, unknown>,
): Record<string, unknown> | null {
    const bucket = bucketRecord(candidate);
    if (bucket?.id !== expectedBucket || bucket.name !== expectedBucket
        || bucket.public !== (request.public === true)) return null;
    return { bucket: { id: expectedBucket, name: expectedBucket, public: request.public === true } };
}

function safeDeletedBucket(
    candidate: unknown,
    expectedBucket: string,
    expectedRevision: string,
): Record<string, unknown> | null {
    const receipt = bucketRecord(candidate);
    return receipt?.id === expectedBucket
        && receipt.deleted === true
        && receipt.require_empty === true
        && receipt.previous_revision === expectedRevision
        && receipt.new_revision === null
        ? {
            bucket_id: expectedBucket,
            deleted: true,
            require_empty: true,
            previous_revision: expectedRevision,
            new_revision: null,
        }
        : null;
}

type MutationReadbackExpectation = {
    operation: string;
    ref: string;
    response: HttpResult<unknown>;
    expectedBucket: string;
    request: Record<string, unknown>;
    previousRevision: string | null;
    expectedNewRevision?: string;
};

function mutationReadbackResponse(expectation: MutationReadbackExpectation): ReleaseControlToolResponse {
    const { operation, ref, response, expectedBucket, request, previousRevision, expectedNewRevision } = expectation;
    const readback = safeExactBucket(response.data, expectedBucket);
    const validReadback = readback?.name === expectedBucket
        && readback.revision !== null
        && (expectedNewRevision === undefined || readback.revision === expectedNewRevision)
        && bucketMatchesRequest(readback, request);
    if (!response.ok || !validReadback || !readback) {
        return releaseControlFailure(operation, "OUTCOME_UNKNOWN", response.transportError ? null : response.status);
    }
    return releaseControlSuccess(operation, {
        project_ref: ref,
        bucket_id: expectedBucket,
        previous_revision: previousRevision,
        new_revision: readback.revision,
        bucket: readback,
    });
}

type BucketResponseExpectation = {
    operation: string;
    ref: string;
    response: HttpResult<unknown>;
    operationKind: "read" | "mutation";
    safePayload: (candidate: unknown) => Record<string, unknown> | null;
};

function bucketResponse(expectation: BucketResponseExpectation): ReleaseControlToolResponse {
    const { operation, ref, response, operationKind, safePayload } = expectation;
    if (!response.ok) {
        return operationKind === "mutation"
            ? releaseControlMutationFailure(operation, response)
            : releaseControlFailure(operation, "HTTP_ERROR", response.transportError ? null : response.status);
    }
    const payload = safePayload(response.data);
    if (!payload) {
        return operationKind === "mutation"
            ? releaseControlFailure(operation, "OUTCOME_UNKNOWN", response.status)
            : releaseControlFailure(operation, "INVALID_RESPONSE", null);
    }
    return releaseControlSuccess(operation, { project_ref: ref, ...payload });
}

function createBucketRequest(args: Record<string, unknown>): Record<string, unknown> {
    assertBucketSettings(args);
    const request: Record<string, unknown> = { name: requiredText(args, "bucket") };
    if (args.public !== undefined) request.public = args.public;
    if (args.file_size_limit !== undefined) request.file_size_limit = args.file_size_limit;
    if (args.allowed_mime_types !== undefined) request.allowed_mime_types = args.allowed_mime_types;
    return request;
}

function updateBucketRequest(args: Record<string, unknown>): Record<string, unknown> {
    assertBucketSettings(args);
    const settings = Object.fromEntries(
        ["public", "file_size_limit", "allowed_mime_types"]
            .filter((field) => args[field] !== undefined)
            .map((field) => [field, args[field]]),
    );
    if (Object.keys(settings).length === 0) throw new Error("Bucket update requires at least one field");
    return { expected_revision: requiredBucketRevision(args), ...settings };
}

function equalAllowedMimeTypes(candidate: unknown, expected: unknown): boolean {
    if (!Array.isArray(expected)) return false;
    if (expected.length === 0 && candidate === null) return true;
    return Array.isArray(candidate)
        && candidate.length === expected.length
        && candidate.every((mimeType, index) => mimeType === expected[index]);
}

function bucketMatchesRequest(candidate: unknown, request: Record<string, unknown>): boolean {
    const bucket = bucketRecord(candidate);
    if (!bucket) return false;
    if (request.public !== undefined && bucket.public !== request.public) return false;
    if (request.file_size_limit !== undefined && bucket.file_size_limit !== request.file_size_limit) return false;
    return request.allowed_mime_types === undefined
        || equalAllowedMimeTypes(bucket.allowed_mime_types, request.allowed_mime_types);
}

async function createBucketMutationReceipt(
    http: HttpTransport,
    ref: string,
    bucket: string,
    request: Record<string, unknown>,
): Promise<ReleaseControlToolResponse> {
    return bucketResponse({
        operation: "storage.create_bucket",
        ref,
        response: await http.post(storageBucketPath(ref), request),
        operationKind: "mutation",
        safePayload: (candidate) => safeCreatedBucketReceipt(candidate, bucket, request),
    });
}

function safeUpdatedBucket(
    candidate: unknown,
    expectedBucket: string,
    expectedRevision: string,
    request: Record<string, unknown>,
): SafeBucket | null {
    const receipt = bucketRecord(candidate);
    const bucket = safeExactBucket(candidate, expectedBucket);
    return bucket
        && bucket.name === expectedBucket
        && bucket.revision !== null
        && bucket.revision !== expectedRevision
        && receipt?.previous_revision === expectedRevision
        && receipt.new_revision === bucket.revision
        && bucketMatchesRequest(bucket, request)
        ? bucket
        : null;
}

async function listBuckets(http: HttpTransport, args: Record<string, unknown>): Promise<ReleaseControlToolResponse> {
    const ref = requiredProjectRef(args);
    return bucketResponse({
        operation: "storage.list_buckets",
        ref,
        response: await http.get(storageBucketPath(ref)),
        operationKind: "read",
        safePayload: (candidate) => {
            const buckets = safeBucketList(candidate);
            return buckets ? { buckets } : null;
        },
    });
}

async function getBucket(http: HttpTransport, args: Record<string, unknown>): Promise<ReleaseControlToolResponse> {
    const ref = requiredProjectRef(args);
    const bucket = requiredBucketId(args);
    return bucketResponse({
        operation: "storage.get_bucket",
        ref,
        response: await http.get(storageBucketPath(ref, bucket)),
        operationKind: "read",
        safePayload: (candidate) => {
            const safeReadback = safeBucket(candidate, bucket);
            return safeReadback ? { bucket: safeReadback } : null;
        },
    });
}

async function createBucket(http: HttpTransport, args: Record<string, unknown>): Promise<ReleaseControlToolResponse> {
    const ref = requiredProjectRef(args);
    const request = createBucketRequest(args);
    const bucket = request.name as string;
    const bucketPath = storageBucketPath(ref, bucket);
    const receipt = await createBucketMutationReceipt(http, ref, bucket, request);
    if (receipt.isError) return receipt;
    const expectedReadback = { ...request, public: request.public === true };
    return mutationReadbackResponse({
        operation: "storage.create_bucket",
        ref,
        response: await http.get(bucketPath),
        expectedBucket: bucket,
        request: expectedReadback,
        previousRevision: null,
    });
}

async function updateBucket(http: HttpTransport, args: Record<string, unknown>): Promise<ReleaseControlToolResponse> {
    const ref = requiredProjectRef(args);
    const bucket = requiredBucketId(args);
    const request = updateBucketRequest(args);
    const expectedRevision = request.expected_revision as string;
    const bucketPath = storageBucketPath(ref, bucket);
    const mutation = await http.put(bucketPath, request);
    if (!mutation.ok) return releaseControlMutationFailure("storage.update_bucket", mutation);
    const updated = safeUpdatedBucket(mutation.data, bucket, expectedRevision, request);
    if (!updated) return releaseControlFailure("storage.update_bucket", "OUTCOME_UNKNOWN", mutation.status);
    return mutationReadbackResponse({
        operation: "storage.update_bucket",
        ref,
        response: await http.get(bucketPath),
        expectedBucket: bucket,
        request,
        previousRevision: expectedRevision,
        expectedNewRevision: updated.revision ?? undefined,
    });
}

async function deleteBucket(http: HttpTransport, args: Record<string, unknown>): Promise<ReleaseControlToolResponse> {
    const ref = requiredProjectRef(args);
    const bucket = requiredBucketId(args);
    const expectedRevision = requiredBucketRevision(args);
    assertEmptyBucketDeletion(args);
    const bucketPath = storageBucketPath(ref, bucket);
    const deletePath = `${bucketPath}?expected_revision=${encodeURIComponent(expectedRevision)}&require_empty=true`;
    const receipt = bucketResponse({
        operation: "storage.delete_bucket",
        ref,
        response: await http.delete(deletePath),
        operationKind: "mutation",
        safePayload: (candidate) => safeDeletedBucket(candidate, bucket, expectedRevision),
    });
    if (receipt.isError) return receipt;
    const readback = await http.get(bucketPath);
    if (readback.ok || readback.transportError || readback.status !== 404) {
        return releaseControlFailure("storage.delete_bucket", "OUTCOME_UNKNOWN", readback.transportError ? null : readback.status);
    }
    return receipt;
}

function extractSafeStorageLimitsSummary(candidate: unknown): {
    file_size_limit: number;
    custom_file_size_limit: number | null;
    platform_max_upload_bytes: number | null;
    one_shot_max_upload_bytes: number | null;
    tus_max_size_bytes: number | null;
} | null {
    const raw = bucketRecord(candidate);
    if (!raw || typeof raw.fileSizeLimit !== "number" || !Number.isSafeInteger(raw.fileSizeLimit) || raw.fileSizeLimit <= 0) {
        return null;
    }
    const optionalPositiveInt = (val: unknown): number | null =>
        typeof val === "number" && Number.isSafeInteger(val) && val > 0 ? val : null;
    const custom = raw.customFileSizeLimit === null || raw.customFileSizeLimit === undefined
        ? null
        : optionalPositiveInt(raw.customFileSizeLimit);
    if (raw.customFileSizeLimit !== undefined && raw.customFileSizeLimit !== null && custom === null) {
        return null;
    }
    return {
        file_size_limit: raw.fileSizeLimit,
        custom_file_size_limit: custom,
        platform_max_upload_bytes: optionalPositiveInt(raw.platformMaxUploadBytes),
        one_shot_max_upload_bytes: optionalPositiveInt(raw.oneShotMaxUploadBytes),
        tus_max_size_bytes: optionalPositiveInt(raw.tusMaxSizeBytes),
    };
}

async function getProjectStorageLimits(
    http: HttpTransport,
    args: Record<string, unknown>,
): Promise<ReleaseControlToolResponse> {
    const ref = requiredProjectRef(args);
    const response = await http.get(`/v1/projects/${encodeURIComponent(ref)}/config/storage`);
    if (!response.ok) {
        return releaseControlFailure(
            "storage.limits_get",
            "HTTP_ERROR",
            response.transportError ? null : response.status,
            { project_ref: ref },
        );
    }
    const summary = extractSafeStorageLimitsSummary(response.data);
    if (!summary) {
        return releaseControlFailure("storage.limits_get", "INVALID_RESPONSE", response.status, { project_ref: ref });
    }
    return releaseControlSuccess("storage.limits_get", {
        project_ref: ref,
        ...summary,
    });
}

async function setProjectStorageLimits(
    http: HttpTransport,
    args: Record<string, unknown>,
): Promise<ReleaseControlToolResponse> {
    const ref = requiredProjectRef(args);
    const isReset = args.reset === true;
    if (isReset && args.file_size_limit !== undefined) {
        throw new Error("Pass either 'file_size_limit' or 'reset=true' for 'limits_set', not both");
    }
    if (!isReset && args.file_size_limit === undefined) {
        throw new Error("'file_size_limit' (or 'reset=true') is required for 'limits_set'");
    }
    const desiredLimit = isReset ? null : (args.file_size_limit as number);
    if (!isReset && !isFileSizeLimit(desiredLimit)) {
        throw new Error("'file_size_limit' must be a positive safe integer or size string");
    }
    const path = `/v1/projects/${encodeURIComponent(ref)}/config/storage`;
    const mutation = await http.patch(path, { fileSizeLimit: desiredLimit });
    if (!mutation.ok) {
        return releaseControlMutationFailure("storage.limits_set", mutation, { project_ref: ref });
    }
    const readback = await http.get(path);
    const confirmed = readback.ok ? extractSafeStorageLimitsSummary(readback.data) : null;
    if (!confirmed || (isReset ? confirmed.custom_file_size_limit !== null : confirmed.custom_file_size_limit !== desiredLimit)) {
        return releaseControlFailure(
            "storage.limits_set",
            "OUTCOME_UNKNOWN",
            readback.transportError ? null : readback.status,
            { project_ref: ref },
        );
    }
    return releaseControlSuccess("storage.limits_set", {
        project_ref: ref,
        ...confirmed,
    });
}

type BucketActionHandler = (
    http: HttpTransport,
    args: Record<string, unknown>,
) => Promise<ReleaseControlToolResponse>;

const BUCKET_ACTION_HANDLERS = {
    list_buckets: listBuckets,
    get_bucket: getBucket,
    create_bucket: createBucket,
    update_bucket: updateBucket,
    delete_bucket: deleteBucket,
    limits_get: getProjectStorageLimits,
    limits_set: setProjectStorageLimits,
} satisfies Record<string, BucketActionHandler>;

type BucketAction = keyof typeof BUCKET_ACTION_HANDLERS;

function executeBucketAction(
    action: string,
    http: HttpTransport,
    args: Record<string, unknown>,
): Promise<ReleaseControlToolResponse> | null {
    if (!Object.hasOwn(BUCKET_ACTION_HANDLERS, action)) return null;
    return BUCKET_ACTION_HANDLERS[action as BucketAction](http, args);
}

export function registerStorageTools(
    server: ToolServer,
    http: HttpTransport,
    options: { projectRef?: string; env?: NodeJS.ProcessEnv } = {},
): void {
    const defaultRef = options.projectRef;
    const envSource = options.env ?? process.env;
    registerTool(server,
        "storage",
        `S3/MinIO storage bucket, project upload limits & project-scoped S3 backend management.
Actions: status, list_buckets, get_bucket, create_bucket, update_bucket, delete_bucket, limits_get, limits_set, config_get, config_set, config_probe, config_adoption_plan, config_adopt, list_files, upload_base64, delete_file, upload, upload_file`,
        {
            action: withDescription(stringEnum([
                "status", "list_buckets", "get_bucket", "create_bucket", "update_bucket", "delete_bucket",
                "limits_get", "limits_set",
                "config_get", "config_set", "config_probe", "config_adoption_plan", "config_adopt",
                "list_files", "upload_base64", "delete_file", "upload", "upload_file",
            ]), "Action"),
            ref: optional(Type.String({ pattern: PROJECT_REF_PATTERN.source }), "[*] Project ref"),
            bucket: optional(Type.String({ pattern: BUCKET_ID_PATTERN.source }), "[get_bucket/create_bucket/update_bucket/delete_bucket/config_set/config_adopt/list_files/upload_base64/delete_file/upload/upload_file] Logical bucket ID or physical S3 bucket name"),
            s3_bucket: optional(Type.String({ pattern: PHYSICAL_S3_BUCKET_PATTERN.source }), "[config_set/config_adopt] Physical S3 bucket name"),
            endpoint: optional(Type.String(), "[config_set/config_adopt] Exact S3 HTTP/HTTPS origin URL (must match operator-allowed S3 origins)"),
            region: optional(Type.String({ pattern: S3_REGION_PATTERN.source }), "[config_set/config_adopt] Lowercase S3 region identifier"),
            prefix: optional(Type.String(), "[config_set/config_adopt] Optional S3 key prefix for project isolation"),
            virtual_hosted_style: optional(Type.Boolean(), "[config_set/config_adopt] Use virtual-hosted-style S3 addressing (default: false)"),
            enabled: optional(Type.Boolean(), "[config_set/config_adopt] Enable project-scoped S3 routing (default: true)"),
            from_env: optional(Type.Boolean(), "[config_set/config_adopt] Read S3_ACCESS_KEY_ID/S3_SECRET_ACCESS_KEY (or AWS_*) from process environment"),
            access_key_id_env: optional(Type.String({ pattern: ENV_VAR_NAME_PATTERN.source }), "[config_set/config_adopt] Environment variable holding S3 access key ID"),
            secret_access_key_env: optional(Type.String({ pattern: ENV_VAR_NAME_PATTERN.source }), "[config_set/config_adopt] Environment variable holding S3 secret access key"),
            session_token_env: optional(Type.String({ pattern: ENV_VAR_NAME_PATTERN.source }), "[config_set/config_adopt] Environment variable holding optional S3 session token"),
            access_key_id: optional(Type.String(), "[config_set/config_adopt] S3 access key ID (prefer --access_key_id_env or --from_env)"),
            secret_access_key: optional(Type.String(), "[config_set/config_adopt] S3 secret access key (prefer --secret_access_key_env or --from_env)"),
            session_token: optional(Type.String(), "[config_set/config_adopt] Optional S3 session token"),
            expected_fingerprint: optional(Type.String(), "[config_adopt] Optional adoption-plan fingerprint CAS guard"),
            public: optional(Type.Boolean(), "[create_bucket/update_bucket] Public bucket access"),
            file_size_limit: withDescription(fileSizeLimitSchema, "[create_bucket/update_bucket/limits_set] Per-file size limit in bytes or size string (e.g. 500MiB, 1GiB)"),
            reset: optional(Type.Boolean(), "[limits_set] Reset custom project fileSizeLimit back to platform default"),
            allowed_mime_types: withDescription(allowedMimeTypesSchema, "[create_bucket/update_bucket] MIME types as a comma-separated or JSON array"),
            expected_revision: optional(Type.String({ pattern: COMBINED_EXPECTED_REVISION_PATTERN.source }), "[update_bucket/delete_bucket/config_set/config_adopt] Exact revision from readback ('absent' or UUID for config_set)"),
            require_empty: optional(Type.Boolean(), "[delete_bucket] Must be true; deletion never empties a bucket"),
            filename: optional(Type.String(), "[upload_base64/delete_file/upload/upload_file] File name/path"),
            base64_content: optional(Type.String(), "[upload_base64] Base64 encoded content"),
            mime_type: optional(Type.String(), "[upload_base64/upload/upload_file] MIME type (default: application/octet-stream)"),
            file_path: optional(Type.String(), "[upload/upload_file] Local file path to upload"),
            file: optional(Type.String(), "[upload/upload_file] Alias for file_path"),
            path: optional(Type.String(), "[upload/upload_file] Alias for file_path"),
            timeout_ms: optional(Type.Integer({ minimum: 1, maximum: 36 * 60_000 }), "[upload/upload_file] Request timeout in milliseconds (default: 2160000 ms / 36 min)"),
        },
        async (rawArgs) => {
            const action = String(rawArgs.action) as StorageAction;
            assertActionArguments(action, rawArgs);
            const args = action !== "status" && rawArgs.ref === undefined && defaultRef
                ? { ...rawArgs, ref: defaultRef }
                : rawArgs;
            const bucketAction = executeBucketAction(action, http, args);
            const bucketActionResponse = bucketAction ? await bucketAction : null;
            if (bucketActionResponse) return bucketActionResponse;

            if (action === "config_get") return getStorageConfig(http, args);
            if (action === "config_set") return setStorageConfig(http, args, envSource);
            if (action === "config_probe") return probeStorageConfig(http, args);
            if (action === "config_adoption_plan") return getStorageAdoptionPlan(http, args);
            if (action === "config_adopt") return adoptStorageConfig(http, args, envSource);

            let text: string;
            switch (action) {
                case "status":
                    text = JSON.stringify((await http.get("/v1/storage/status")).data, null, 2);
                    break;
                case "list_files": {
                    const ref = requiredProjectRef(args);
                    const bucket = requiredBucketId(args);
                    const response = await http.get(`/v1/storage/${ref}/buckets/${bucket}/files`);
                    if (!response.ok) { text = `❌ Failed (${response.status})`; break; }
                    const files = response.data;
                    if (!Array.isArray(files) || !files.length) { text = "No files."; break; }
                    text = `📁 Files (${files.length}):\n` + files.map((raw: unknown) => {
                        const file = raw && typeof raw === "object" ? raw as Record<string, unknown> : {};
                        const size = typeof file["size"] === "number" ? file["size"] : 0;
                        return `  - ${String(file["name"] ?? "")} (${size ? (size / 1024).toFixed(1) + "KB" : "?"})`;
                    }).join("\n");
                    break;
                }
                case "upload_base64": {
                    const ref = requiredProjectRef(args);
                    const bucket = requiredBucketId(args);
                    const filename = requiredText(args, "filename");
                    const base64Content = requiredText(args, "base64_content");
                    try {
                        const buffer = Buffer.from(base64Content, "base64");
                        const blob = new Blob([buffer], { type: typeof args.mime_type === "string" ? args.mime_type : "application/octet-stream" });
                        const formData = new FormData();
                        formData.append("file", blob, filename);
                        const response = await http.postMultipart(`/v1/storage/${ref}/buckets/${bucket}/upload`, formData);
                        text = response.ok ? `✅ File ${filename} uploaded to ${bucket}` : `❌ Upload failed (${response.status})`;
                    } catch (error: unknown) {
                        text = `❌ Error: ${error instanceof Error ? error.message : String(error)}`;
                    }
                    break;
                }
                case "delete_file": {
                    const ref = requiredProjectRef(args);
                    const bucket = requiredBucketId(args);
                    const filename = requiredText(args, "filename");
                    text = (await http.delete(`/v1/storage/${ref}/buckets/${bucket}/files/${filename}`)).ok
                        ? `✅ File ${filename} deleted` : "❌ Failed";
                    break;
                }
                case "upload":
                case "upload_file": {
                    const ref = requiredProjectRef(args);
                    const bucket = requiredBucketId(args);
                    const rawFilePath = args.file_path ?? args.file ?? args.path;
                    if (typeof rawFilePath !== "string" || !rawFilePath.trim()) {
                        throw new Error(`'file_path' (or '--file') required for '${action}'`);
                    }
                    const resolvedFilePath = resolve(process.cwd(), rawFilePath.trim());
                    if (!existsSync(resolvedFilePath)) {
                        throw new Error(`File not found: ${resolvedFilePath}`);
                    }
                    const stat = statSync(resolvedFilePath);
                    if (!stat.isFile()) {
                        throw new Error(`Path is not a regular file: ${resolvedFilePath}`);
                    }
                    const filename = typeof args.filename === "string" && args.filename.trim()
                        ? args.filename.trim()
                        : basename(resolvedFilePath);
                    const mimeType = typeof args.mime_type === "string" && args.mime_type.trim()
                        ? args.mime_type.trim()
                        : "application/octet-stream";
                    let timeoutMs = DEFAULT_UPLOAD_TIMEOUT_MS;
                    if (args.timeout_ms !== undefined) {
                        const parsed = typeof args.timeout_ms === "number"
                            ? args.timeout_ms
                            : (typeof args.timeout_ms === "string" && /^\d+$/.test(args.timeout_ms) ? Number(args.timeout_ms) : NaN);
                        if (!Number.isSafeInteger(parsed) || parsed <= 0 || parsed > DEFAULT_UPLOAD_TIMEOUT_MS) {
                            throw new Error(`'timeout_ms' must be a positive integer up to ${DEFAULT_UPLOAD_TIMEOUT_MS} ms`);
                        }
                        timeoutMs = parsed;
                    }
                    try {
                        const blob = typeof openAsBlob === "function"
                            ? await openAsBlob(resolvedFilePath, { type: mimeType })
                            : new Blob([readFileSync(resolvedFilePath)], { type: mimeType });
                        const formData = new FormData();
                        formData.append("file", blob, filename);
                        formData.append("path", filename);
                        const response = await http.postMultipart(
                            `/v1/storage/${ref}/buckets/${bucket}/upload`,
                            formData,
                            { timeoutMs },
                        );
                        const errMessage = (response.data as { message?: string; error?: string })?.message
                            || (response.data as { message?: string; error?: string })?.error;
                        text = response.ok
                            ? `✅ File ${filename} (${formatBytes(stat.size)}) uploaded to ${bucket}`
                            : `❌ Upload failed (${response.status}${errMessage ? `: ${errMessage}` : ""})`;
                    } catch (error: unknown) {
                        text = `❌ Error: ${error instanceof Error ? error.message : String(error)}`;
                    }
                    break;
                }
                default:
                    return releaseControlFailure(`storage.${action}`, "INVALID_RESPONSE", null);
            }
            return { content: [{ type: "text", text }] };
        },
    );
}
