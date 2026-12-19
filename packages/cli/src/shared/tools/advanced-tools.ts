/**
 * Advanced — Split into 3 compound tools: edge_functions, secrets, platform
 */
import { createHash, timingSafeEqual } from "node:crypto";
import {
    closeSync,
    constants as fsConstants,
    existsSync,
    fstatSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    readFileSync,
    readdirSync,
    rmSync,
    statSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve, sep } from "node:path";
import { Type } from "typebox";
import { buildFunctionAot, validateFunctionAot } from "./function-aot";
import { parseDotEnv } from "../local-vars";
import { decodedSchema, optional, stringEnum, withDescription } from "../schema";
import { projectRefPathSegment } from "../project-ref";
import { registerTool, type ToolServer } from "../tool-server";
import type { HttpResult, HttpTransport } from "../transports/http";
import {
    releaseControlFailure,
    releaseControlMutationFailure,
    releaseControlSuccess,
    type ReleaseControlToolResponse,
} from "./release-control-response";
import {
    confirmedFunctionConfigMutation,
    confirmedFunctionDeletion,
    projectedCompatEpoch,
    projectedCompatFlags,
    projectedFunctionIdentity,
    projectedFunctionList,
    validCommittedFunctionActivationId as validCommittedActivationId,
    validObservedFunctionActivationId as validObservedActivationId,
    type FunctionConfigInput as EdgeFunctionConfigInput,
} from "./edge-function-response";
import {
    EDGE_RUNTIME_COMPAT_FLAGS,
    MAX_EDGE_RUNTIME_COMPAT_EPOCH,
    normalizeEdgeRuntimeCompatFlags,
    type EdgeRuntimeCompatFlag,
} from "@supacloud/delivery/runtime-compat";
import {
    deployFunctionManifest,
} from "./project-function-release";
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
const FORBIDDEN_BUNDLE_SEGMENTS = new Set(["node_modules", ".git"]);
const EDGE_FUNCTION_DEPLOY_TIMEOUT_MS = 5 * 60_000;
const FUNCTION_FRAMEWORKS = ["fetch", "elysia", "hono", "sveltekit-function"] as const;
type FunctionFramework = typeof FUNCTION_FRAMEWORKS[number];

function scaffoldFiles(framework: FunctionFramework, slug: string): Record<string, string> {
    if (framework === "elysia") {
        return {
            "package.json": JSON.stringify({
                private: true,
                type: "module",
                dependencies: { elysia: "2.0.0-rc.9" },
            }, null, 2) + "\n",
            "index.ts": `import { Elysia } from "elysia";\n\nexport default new Elysia()\n  .get("/", () => ({ function: "${slug}", framework: "elysia" }));\n`,
        };
    }
    if (framework === "hono") {
        return {
            "package.json": JSON.stringify({
                private: true,
                type: "module",
                dependencies: { hono: "^4.13.5" },
            }, null, 2) + "\n",
            "index.ts": `import { Hono } from "hono";\n\nconst app = new Hono();\napp.get("/", (context) => context.json({ function: "${slug}", framework: "hono" }));\n\nexport default app;\n`,
        };
    }
    if (framework === "sveltekit-function") {
        return {
            "package.json": JSON.stringify({
                private: true,
                type: "module",
                scripts: { build: "vite build" },
                devDependencies: {
                    "@supacloud/function-adapter": "^0.1.0",
                    "@sveltejs/kit": "^3.0.1",
                    "@sveltejs/vite-plugin-svelte": "^7.3.0",
                    svelte: "^5.57.0",
                    vite: "^8.2.2",
                },
            }, null, 2) + "\n",
            "vite.config.ts": `import { sveltekit } from "@sveltejs/kit/vite";\nimport adapter from "@supacloud/function-adapter/sveltekit-adapter";\nimport { defineConfig } from "vite";\n\nexport default defineConfig({ plugins: [sveltekit({ adapter: adapter() })] });\n`,
            "src/routes/+server.ts": `export function GET() {\n  return Response.json({ function: "${slug}", framework: "sveltekit-function" });\n}\n`,
        };
    }
    return { "index.ts": `export default function handler(request: Request) {\n  return Response.json({ function: "${slug}", path: new URL(request.url).pathname });\n}\n` };
}

function scaffoldFunction(pathArg: unknown, slug: unknown, framework: unknown): string {
    if (typeof slug !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(slug)) {
        throw new Error("'slug' required for 'scaffold'");
    }
    if (typeof framework !== "string" || !FUNCTION_FRAMEWORKS.includes(framework as FunctionFramework)) {
        throw new Error("'framework' required for 'scaffold'");
    }
    const target = resolve(typeof pathArg === "string" ? pathArg : join("supabase", "functions", slug));
    if (existsSync(target)) throw new Error(`Scaffold target already exists: ${target}`);
    const files = scaffoldFiles(framework as FunctionFramework, slug);
    for (const [relativePath, contents] of Object.entries(files)) {
        const destination = join(target, relativePath);
        mkdirSync(resolve(destination, ".."), { recursive: true });
        writeFileSync(destination, contents, { flag: "wx" });
    }
    return JSON.stringify({ success: true, framework, path: target, files: Object.keys(files) }, null, 2);
}

type OpenFileIdentity = {
    dev: bigint;
    ino: bigint;
    size: bigint;
    mtimeNs: bigint;
    ctimeNs: bigint;
};

function openFileIdentity(descriptor: number): OpenFileIdentity {
    const state = fstatSync(descriptor, { bigint: true });
    if (!state.isFile()) throw new Error("Prebundled path must be a regular file");
    return {
        dev: state.dev,
        ino: state.ino,
        size: state.size,
        mtimeNs: state.mtimeNs,
        ctimeNs: state.ctimeNs,
    };
}

function sameOpenFile(left: OpenFileIdentity, right: OpenFileIdentity): boolean {
    return left.dev === right.dev
        && left.ino === right.ino
        && left.size === right.size
        && left.mtimeNs === right.mtimeNs
        && left.ctimeNs === right.ctimeNs;
}

function verifiedUtf8Code(bytes: Buffer): string {
    let code: string;
    try {
        code = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch (error) {
        if (error instanceof TypeError) throw new Error("Prebundled file is not valid UTF-8");
        throw error;
    }
    if (!Buffer.from(code, "utf8").equals(bytes)) {
        throw new Error("Prebundled file does not round-trip as UTF-8");
    }
    return code;
}

function assertExpectedSha256(bytes: Buffer, expectedSha256: string): void {
    if (!SHA256_HEX_PATTERN.test(expectedSha256)) {
        throw new Error("'--expected-sha256' must be a lowercase 64-character SHA-256");
    }
    const actualDigest = createHash("sha256").update(bytes).digest();
    const expectedDigest = Buffer.from(expectedSha256, "hex");
    if (!timingSafeEqual(actualDigest, expectedDigest)) {
        throw new Error("Prebundled file SHA-256 does not match --expected-sha256");
    }
}

function readVerifiedPrebundledCode(pathArg: string, expectedSha256: string): string {
    const descriptor = openSync(resolve(pathArg), fsConstants.O_RDONLY | fsConstants.O_NONBLOCK);
    try {
        const identityBeforeRead = openFileIdentity(descriptor);
        const bytes = readFileSync(descriptor);
        const identityAfterRead = openFileIdentity(descriptor);
        if (BigInt(bytes.byteLength) !== identityBeforeRead.size
            || !sameOpenFile(identityBeforeRead, identityAfterRead)) {
            throw new Error("Prebundled file changed while it was being read");
        }
        assertExpectedSha256(bytes, expectedSha256);
        return verifiedUtf8Code(bytes);
    } finally {
        closeSync(descriptor);
    }
}

function canonicalBundlePath(root: string, filePath: string): string {
    const bundlePath = relative(root, filePath).split(sep).join("/");
    const segments = bundlePath.split("/");
    if (!bundlePath || bundlePath.startsWith("/") || segments.some((segment) => (
        !segment
        || segment === "."
        || segment === ".."
        || segment.startsWith("._")
        || FORBIDDEN_BUNDLE_SEGMENTS.has(segment)
    ))) {
        throw new Error(`Bundle directory contains a forbidden path: ${bundlePath || filePath}`);
    }
    return bundlePath;
}

function readBundleDirectory(root: string, directory: string = root): Record<string, string> {
    const files: Record<string, string> = {};
    const entries = readdirSync(directory, { withFileTypes: true })
        .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
        const entryPath = join(directory, entry.name);
        const bundlePath = canonicalBundlePath(root, entryPath);
        const entryState = lstatSync(entryPath);
        if (entryState.isSymbolicLink()) throw new Error(`Bundle directory must not contain symlinks: ${bundlePath}`);
        if (entryState.isDirectory()) {
            Object.assign(files, readBundleDirectory(root, entryPath));
            continue;
        }
        if (!entryState.isFile()) throw new Error(`Bundle directory must contain only regular files: ${bundlePath}`);
        files[bundlePath] = verifiedUtf8Code(readFileSync(entryPath));
    }
    return files;
}

function preparedBundleFiles(args: Record<string, unknown>): Record<string, string> {
    const files = args.files;
    const bundleDirectory = args["bundle-dir"];
    if ((files === undefined) === (bundleDirectory === undefined)) {
        throw new Error("Exactly one of '--files' or '--bundle-dir' is required for 'deploy_bundle'");
    }
    if (typeof bundleDirectory !== "string") return files as Record<string, string>;
    const resolvedDirectory = resolve(bundleDirectory);
    const rootState = lstatSync(resolvedDirectory);
    if (rootState.isSymbolicLink() || !rootState.isDirectory()) {
        throw new Error("'--bundle-dir' must be a regular directory and must not be a symlink");
    }
    const bundleFiles = readBundleDirectory(resolvedDirectory);
    if (Object.keys(bundleFiles).length === 0) throw new Error("'--bundle-dir' must not be empty");
    return bundleFiles;
}

async function runBunBuild(args: string[]): Promise<{ stdout: string; stderr: string }> {
    try {
        const proc = Bun.spawn(["bun", "build", ...args], {
            stdout: "pipe",
            stderr: "pipe",
        });
        const [stdout, stderr, exitCode] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
            proc.exited,
        ]);
        if (exitCode !== 0) {
            const error = new Error(`bun build exited with code ${exitCode}: ${stderr}`);
            if (error instanceof Error) Object.assign(error, { stdout, stderr });
            throw error;
        }
        return { stdout, stderr };
    } catch (error) {
        const e = error as NodeJS.ErrnoException & { stdout?: string; stderr?: string };
        if (e.code === "ENOENT") {
            throw new Error("Bun is required for local edge function bundling. Install Bun or use deploy_bundle with explicit files.");
        }
        throw error;
    }
}

async function bundleEdgeFunctionPath(pathArg: string): Promise<string> {
    const entrypoint = resolveEntrypoint(pathArg);
    const tmpDir = mkdtempSync(join(tmpdir(), "supacloud-edge-"));
    const outfile = join(tmpDir, `${basename(entrypoint).replace(/\.[^.]+$/, "") || "index"}.js`);
    try {
        const { stderr } = await runBunBuild([entrypoint, "--target", "bun", "--outfile", outfile]);
        const outFileHandle = Bun.file(outfile);
        if (!(await outFileHandle.exists())) throw new Error(`Bundle failed: ${stderr}`);
        return await outFileHandle.text();
    } finally {
        rmSync(tmpDir, { recursive: true, force: true });
    }
}

type PreparedDeployCode =
    | { code: string; prebundled: false }
    | { code: string; prebundled: true; expectedSha256: string };

function prebundledDeployCode(
    pathArg: string,
    expectedSha256: unknown,
    minify: unknown,
): PreparedDeployCode {
    if (typeof expectedSha256 !== "string") {
        throw new Error("'--expected-sha256' required with '--prebundled-path'");
    }
    if (minify !== undefined) {
        throw new Error("'--minify' cannot be combined with '--prebundled-path'");
    }
    return {
        code: readVerifiedPrebundledCode(pathArg, expectedSha256),
        prebundled: true,
        expectedSha256,
    };
}

async function preparedDeployCode(args: Record<string, unknown>): Promise<PreparedDeployCode> {
    const codeArg = args.code;
    const pathArg = args.path;
    const prebundledPath = args["prebundled-path"];
    const sources = [codeArg, pathArg, prebundledPath].filter((source) => source !== undefined);
    if (sources.length !== 1) {
        throw new Error("Exactly one of '--code', '--path', or '--prebundled-path' is required for 'deploy'");
    }
    if (typeof prebundledPath === "string") {
        return prebundledDeployCode(prebundledPath, args["expected-sha256"], args.minify);
    }
    if (args["expected-sha256"] !== undefined) {
        throw new Error("'--expected-sha256' requires '--prebundled-path'");
    }
    if (typeof codeArg === "string") return { code: codeArg, prebundled: false };
    if (typeof pathArg !== "string") throw new Error("Function deploy source is invalid");
    if (args.aot === true) {
        const directory = mkdtempSync(join(tmpdir(), "supacloud-function-aot-"));
        try {
            return await buildFunctionAot(resolveEntrypoint(pathArg), join(directory, "index.js"), {
                ...(typeof args["aot-entry"] === "string" ? { appEntry: args["aot-entry"] } : {}),
                minify: args.minify === true,
            });
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    }
    return bundledDeployCode(pathArg);
}

async function bundledDeployCode(pathArg: string): Promise<PreparedDeployCode> {
    try {
        return { code: await bundleEdgeFunctionPath(pathArg), prebundled: false };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(`Failed to bundle/read path ${pathArg}: ${message}`);
    }
}

function rejectActionSpecificFlags(action: string, args: Record<string, unknown>): void {
    for (const flag of ["prebundled-path", "expected-sha256"]) {
        if (action !== "deploy" && args[flag] !== undefined) {
            throw new Error(`'--${flag}' is not supported for '${action}'`);
        }
    }
    if (action !== "deploy_bundle" && args["bundle-dir"] !== undefined) {
        throw new Error(`'--bundle-dir' is not supported for '${action}'`);
    }
}

function databaseSecretName(action: string, value: unknown, projectApi: boolean | undefined): string | undefined {
    if (action !== "deploy" && (value !== undefined || projectApi !== undefined)) {
        const flag = value !== undefined ? "--database-secret" : "--project-api";
        throw new Error(`'${flag}' is not supported for '${action}'`);
    }
    if (value === undefined) {
        if (projectApi !== undefined) throw new Error("'--project-api' requires '--database-secret'");
    } else if (typeof value !== "string" || value.length > 64 || !/^APP_[A-Z][A-Z0-9_]*_DATABASE_URL$/u.test(value)) {
        throw new Error("'--database-secret' expects an APP_*_DATABASE_URL secret name (max 64 characters), not a connection string");
    }
    return value;
}

function resolveEntrypoint(pathArg: string): string {
    const resolved = resolve(pathArg);
    const stat = statSync(resolved);
    if (!stat.isDirectory()) return resolved;
    const entrypoint = join(resolved, "index.ts");
    if (!existsSync(entrypoint)) {
        throw new Error(`Directory provided but no index.ts found at ${entrypoint}`);
    }
    return entrypoint;
}

const INVALID_BACKGROUND_ROUTES_MESSAGE = "Invalid background_routes JSON array. Use a valid JSON array or comma-separated routes like /queue/*,/render/*.";

function parseBackgroundRoutes(value: string | string[]): unknown {
    if (Array.isArray(value)) return value;
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (!trimmed.startsWith("[")) return trimmed.split(",").map((route) => route.trim()).filter(Boolean);
    try {
        const routes = JSON.parse(trimmed);
        if (Array.isArray(routes) && routes.some((route) => typeof route === "string" && route.trim().startsWith("["))) {
            throw new Error(INVALID_BACKGROUND_ROUTES_MESSAGE);
        }
        return routes;
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new Error(INVALID_BACKGROUND_ROUTES_MESSAGE);
    }
}

const backgroundRoutesSchema = Type.Optional(decodedSchema(
    Type.Union([Type.String(), Type.Array(Type.String())]),
    Type.Array(Type.String()),
    parseBackgroundRoutes,
));

const functionFilesRecordSchema = Type.Record(Type.String(), Type.String());
const functionCapabilitiesRecordSchema = Type.Object({
    secrets: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 128 })),
    outbound_hosts: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 128 })),
    bindings: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { maxItems: 128 })),
    background: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

function parseFunctionCapabilities(input: string | Record<string, unknown>): unknown {
    if (typeof input !== "string") return input;
    try {
        return JSON.parse(input);
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new Error("Invalid capabilities JSON object");
    }
}

const functionCapabilitiesSchema = decodedSchema(
    Type.Union([Type.String(), functionCapabilitiesRecordSchema]),
    functionCapabilitiesRecordSchema,
    parseFunctionCapabilities,
);

const functionLimitsRecordSchema = Type.Object({
    timeout_ms: Type.Optional(Type.Integer({ minimum: 1, maximum: 900_000 })),
    max_request_body_bytes: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
    max_response_body_bytes: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
    wait_until_timeout_ms: Type.Optional(Type.Integer({ minimum: 1, maximum: 900_000 })),
    max_heap_bytes: Type.Optional(Type.Integer({ minimum: 1, maximum: 512 * 1024 * 1024 })),
}, { additionalProperties: false });

function parseFunctionLimits(input: string | Record<string, unknown>): unknown {
    if (typeof input !== "string") return input;
    try {
        return JSON.parse(input);
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new Error("Invalid limits JSON object");
    }
}

const functionLimitsSchema = decodedSchema(
    Type.Union([Type.String(), functionLimitsRecordSchema]),
    functionLimitsRecordSchema,
    parseFunctionLimits,
);

function parseFunctionFiles(input: string | Record<string, string>): unknown {
    if (typeof input !== "string") return input;
    try {
        return JSON.parse(input);
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new Error("Invalid files JSON object");
    }
}

const functionFilesSchema = decodedSchema(
    Type.Union([Type.String(), functionFilesRecordSchema]),
    functionFilesRecordSchema,
    parseFunctionFiles,
);

function positiveFunctionVersion(input: unknown, label: string): string {
    if (typeof input !== "string" && typeof input !== "number") {
        throw new Error(`${label} must be a canonical positive safe integer`);
    }
    const version = String(input);
    if (!POSITIVE_FUNCTION_VERSION_PATTERN.test(version)
        || !Number.isSafeInteger(Number(version))) {
        throw new Error(`${label} must be a canonical positive safe integer`);
    }
    return version;
}

function activeFunctionVersionToken(input: unknown): string {
    if (typeof input !== "string" && typeof input !== "number") {
        throw new Error("Expected active version must be a canonical non-negative safe integer");
    }
    const version = String(input);
    if (!CANONICAL_FUNCTION_VERSION_PATTERN.test(version) || !Number.isSafeInteger(Number(version))) {
        throw new Error("Expected active version must be a canonical non-negative safe integer");
    }
    return version;
}

const CANONICAL_FUNCTION_VERSION_PATTERN = /^(?:0|[1-9][0-9]*)$/;
const POSITIVE_FUNCTION_VERSION_PATTERN = /^[1-9][0-9]*$/;
const SAFE_FUNCTION_SLUG_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const FUNCTION_ACTIVATION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const LEGACY_FUNCTION_ACTIVATION_ID = "legacy";
const FUNCTION_ACTIVATION_ARGUMENTS = new Set([
    "action", "ref", "slug", "version", "expected-active-version", "expected-activation-id",
]);
const FUNCTION_IDENTITY_MUTATIONS = new Set([
    "deploy", "deploy_bundle", "config", "activate", "delete",
]);
const functionVersionSchema = Type.Optional(decodedSchema(
    Type.Union([
        Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
        Type.String({ pattern: POSITIVE_FUNCTION_VERSION_PATTERN.source, maxLength: 16 }),
    ]),
    Type.String({ pattern: POSITIVE_FUNCTION_VERSION_PATTERN.source, maxLength: 16 }),
    (input) => positiveFunctionVersion(input, "Function version"),
));

function parseExpectedActiveVersion(input: unknown): unknown {
    if (input === "absent") return input;
    return activeFunctionVersionToken(input);
}

const expectedActiveVersionSchema = Type.Optional(decodedSchema(
    Type.Union([
        Type.Literal("absent"),
        Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
        Type.String({ pattern: CANONICAL_FUNCTION_VERSION_PATTERN.source, maxLength: 16 }),
    ]),
    Type.Union([
        Type.Literal("absent"),
        Type.String({ pattern: CANONICAL_FUNCTION_VERSION_PATTERN.source, maxLength: 16 }),
    ]),
    parseExpectedActiveVersion,
));

const expectedActivationIdSchema = Type.Optional(Type.Union([
    Type.Literal(LEGACY_FUNCTION_ACTIVATION_ID),
    Type.String({ pattern: FUNCTION_ACTIVATION_ID_PATTERN.source, minLength: 36, maxLength: 36 }),
]));

const compatFlagItemSchema = stringEnum([...EDGE_RUNTIME_COMPAT_FLAGS]);
const compatFlagsArraySchema = Type.Array(compatFlagItemSchema, {
    maxItems: EDGE_RUNTIME_COMPAT_FLAGS.length,
    uniqueItems: true,
});

function parseCompatFlagsInput(input: string | EdgeRuntimeCompatFlag[]): EdgeRuntimeCompatFlag[] {
    if (Array.isArray(input)) return normalizeEdgeRuntimeCompatFlags(input);
    const trimmed = input.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmed);
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            throw new Error("Invalid compat_flags JSON array");
        }
        if (!Array.isArray(parsed)) {
            throw new Error("Invalid compat_flags JSON array");
        }
        return normalizeEdgeRuntimeCompatFlags(parsed);
    }
    const entries = trimmed.split(",").map((entry) => entry.trim()).filter((entry) => entry.length > 0);
    return normalizeEdgeRuntimeCompatFlags(entries);
}

const compatFlagsSchema = Type.Optional(decodedSchema(
    Type.Union([Type.String(), compatFlagsArraySchema]),
    compatFlagsArraySchema,
    parseCompatFlagsInput,
));

const secretListSchema = Type.Array(Type.Object({ name: Type.String(), value: Type.String() }));
const ENVIRONMENT_SECRET_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,255}$/;
const MAX_SECRET_COUNT = 1024;
const MAX_ENVIRONMENT_SECRET_BYTES = 24 * 1024;
const MAX_SECRET_JSON_BYTES = 1024 * 1024;
const INVALID_ENVIRONMENT_SECRET_NAMES_MESSAGE = "Environment secret names are invalid";
const INVALID_ENVIRONMENT_SECRET_VALUES_MESSAGE = "Environment secret values are missing or exceed safe limits";
const INVALID_SECRET_LIST_RESPONSE = "❌ Project secret list response is invalid";

type SecretEntry = { name: string; value: string };

function parseSecrets(value: string | Array<{ name: string; value: string }>): unknown {
    if (Array.isArray(value)) return value;
    const trimmed = value.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
        try {
            return JSON.parse(trimmed);
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            throw new Error("Invalid secrets JSON array");
        }
    }
    return trimmed.split(",").map((entry) => {
        const separator = entry.indexOf("=");
        if (separator <= 0) return { name: entry.trim(), value: "" };
        return {
            name: entry.slice(0, separator).trim(),
            value: entry.slice(separator + 1),
        };
    }).filter((entry) => entry.name);
}

const secretsSchema = Type.Optional(decodedSchema(
    Type.Union([Type.String(), secretListSchema]),
    secretListSchema,
    parseSecrets,
));

function validEnvironmentSecretNames(names: string[]): boolean {
    if (names.length === 0 || names.length > MAX_SECRET_COUNT) return false;
    const uniqueNames = new Set<string>();
    for (const name of names) {
        if (!ENVIRONMENT_SECRET_NAME_PATTERN.test(name) || uniqueNames.has(name)) return false;
        uniqueNames.add(name);
    }
    return true;
}

function parseEnvironmentSecretNames(input: string): unknown {
    const names = input.split(",", MAX_SECRET_COUNT + 1).map((name) => name.trim());
    if (!validEnvironmentSecretNames(names)) {
        throw new Error(INVALID_ENVIRONMENT_SECRET_NAMES_MESSAGE);
    }
    return names;
}

const environmentSecretNamesSchema = Type.Optional(decodedSchema(
    Type.String(),
    Type.Array(Type.String({ pattern: ENVIRONMENT_SECRET_NAME_PATTERN.source }), {
        minItems: 1,
        maxItems: MAX_SECRET_COUNT,
        uniqueItems: true,
    }),
    parseEnvironmentSecretNames,
));

function jsonWithinSecretLimit(payload: unknown): boolean {
    try {
        const serializedPayload = JSON.stringify(payload);
        return serializedPayload !== undefined
            && Buffer.byteLength(serializedPayload) <= MAX_SECRET_JSON_BYTES;
    } catch (error) {
        if (error instanceof TypeError) return false;
        throw error;
    }
}

function maskedSecretEntry(candidate: unknown): SecretEntry | null {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) return null;
    const { name, value } = candidate as Record<string, unknown>;
    if (typeof name !== "string" || !ENVIRONMENT_SECRET_NAME_PATTERN.test(name)) return null;
    if (value !== "********") return null;
    return { name, value: "********" };
}

function projectedMaskedSecrets(payload: unknown): SecretEntry[] | null {
    if (!Array.isArray(payload) || payload.length > MAX_SECRET_COUNT) return null;
    if (!jsonWithinSecretLimit(payload)) return null;
    const secretNames = new Set<string>();
    const projectedSecrets: SecretEntry[] = [];
    for (const candidate of payload) {
        const secret = maskedSecretEntry(candidate);
        if (!secret || secretNames.has(secret.name)) return null;
        secretNames.add(secret.name);
        projectedSecrets.push(secret);
    }
    return projectedSecrets;
}

function secretsFromEnvironment(
    names: string[],
    environment: NodeJS.ProcessEnv,
): SecretEntry[] {
    const secrets = names.map((name) => {
        const secretValue = environment[name];
        if (typeof secretValue !== "string" || secretValue.length === 0
            || Buffer.byteLength(secretValue) > MAX_ENVIRONMENT_SECRET_BYTES) {
            throw new Error(INVALID_ENVIRONMENT_SECRET_VALUES_MESSAGE);
        }
        return { name, value: secretValue };
    });
    if (!jsonWithinSecretLimit(secrets)) {
        throw new Error(INVALID_ENVIRONMENT_SECRET_VALUES_MESSAGE);
    }
    return secrets;
}

function secretsForUpsert(
    inlineSecrets: SecretEntry[] | undefined,
    environmentNames: string[] | undefined,
    environment: NodeJS.ProcessEnv,
): SecretEntry[] {
    if (inlineSecrets !== undefined && environmentNames !== undefined) {
        throw new Error("'--from-env' cannot be combined with '--secrets'");
    }
    if (environmentNames !== undefined) {
        return secretsFromEnvironment(environmentNames, environment);
    }
    if (!inlineSecrets?.length) throw new Error("'secrets' array required");
    return inlineSecrets;
}

async function readSecretStdin(): Promise<string> {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    }
    return Buffer.concat(chunks).toString("utf8");
}

async function promptSecretMasked(question: string): Promise<string> {
    if (!process.stdin.isTTY || !process.stderr.isTTY) {
        throw new Error("secrets put requires piped stdin or an interactive TTY");
    }
    process.stderr.write(question);
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    if (typeof stdin.setRawMode === "function") {
        stdin.setRawMode(true);
    }
    stdin.resume();
    return new Promise<string>((resolvePrompt, rejectPrompt) => {
        let buffer = "";
        const cleanup = () => {
            stdin.removeListener("data", onData);
            if (typeof stdin.setRawMode === "function") {
                stdin.setRawMode(Boolean(wasRaw));
            }
            stdin.pause();
        };
        const onData = (chunk: Buffer | string) => {
            const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
            for (const ch of text) {
                if (ch === "\r" || ch === "\n") {
                    process.stderr.write("\n");
                    cleanup();
                    resolvePrompt(buffer);
                    return;
                }
                if (ch === "\u0003") {
                    process.stderr.write("\n");
                    cleanup();
                    rejectPrompt(new Error("Secret prompt cancelled"));
                    return;
                }
                if (ch === "\u007f" || ch === "\b") {
                    buffer = buffer.slice(0, -1);
                } else {
                    buffer += ch;
                }
            }
        };
        stdin.on("data", onData);
    });
}

function validateAndLimitSecrets(entries: SecretEntry[]): SecretEntry[] {
    if (entries.length === 0 || entries.length > MAX_SECRET_COUNT) {
        throw new Error(INVALID_ENVIRONMENT_SECRET_NAMES_MESSAGE);
    }
    const seen = new Set<string>();
    for (const entry of entries) {
        if (!ENVIRONMENT_SECRET_NAME_PATTERN.test(entry.name) || seen.has(entry.name)) {
            throw new Error(`Invalid or duplicate secret name '${entry.name}'`);
        }
        seen.add(entry.name);
        if (!entry.value || Buffer.byteLength(entry.value) > MAX_ENVIRONMENT_SECRET_BYTES) {
            throw new Error(INVALID_ENVIRONMENT_SECRET_VALUES_MESSAGE);
        }
    }
    if (!jsonWithinSecretLimit(entries)) {
        throw new Error(INVALID_ENVIRONMENT_SECRET_VALUES_MESSAGE);
    }
    return entries;
}

function parseBulkSecretsContent(rawContent: string, filePath: string): SecretEntry[] {
    const trimmed = rawContent.trim();
    if (!trimmed) {
        throw new Error(`Secrets file is empty: ${filePath}`);
    }
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmed);
        } catch (error) {
            throw new Error(`Invalid JSON secrets file ${filePath}: ${error instanceof Error ? error.message : String(error)}`);
        }
        if (Array.isArray(parsed)) {
            const entries: SecretEntry[] = parsed.map((item) => {
                if (!item || typeof item !== "object" || Array.isArray(item)) {
                    throw new Error(`Invalid secret entry in ${filePath}`);
                }
                const record = item as Record<string, unknown>;
                if (typeof record.name !== "string" || typeof record.value !== "string") {
                    throw new Error(`Each array entry in ${filePath} must have string 'name' and 'value'`);
                }
                return { name: record.name.trim(), value: record.value };
            });
            return validateAndLimitSecrets(entries);
        }
        if (parsed && typeof parsed === "object") {
            const entries: SecretEntry[] = Object.entries(parsed as Record<string, unknown>).map(([name, value]) => {
                if (typeof value !== "string") {
                    throw new Error(`Secret '${name}' in ${filePath} must have a string value`);
                }
                return { name: name.trim(), value };
            });
            return validateAndLimitSecrets(entries);
        }
        throw new Error(`Secrets JSON file ${filePath} must contain an object or array`);
    }
    const parsedMap = parseDotEnv(rawContent);
    const entries = Object.entries(parsedMap).map(([name, value]) => ({ name, value }));
    if (entries.length === 0) {
        throw new Error(`No secrets found in ${filePath}`);
    }
    return validateAndLimitSecrets(entries);
}

const INVALID_FUNCTION_LIST_RESPONSE = "❌ Edge Function list response is invalid";
const INVALID_FUNCTION_SOURCE_RESPONSE = "❌ Edge Function source response is invalid";

function invalidFunctionReadResponse(message: string): ReleaseControlToolResponse {
    return { isError: true, content: [{ type: "text", text: message }] };
}

function functionListResponse(response: HttpResult<unknown>): ReleaseControlToolResponse {
    if (!response.ok) return invalidFunctionReadResponse(`❌ Failed (${response.status})`);
    const functions = projectedFunctionList(response.data);
    return functions
        ? { content: [{ type: "text", text: JSON.stringify(functions, null, 2) }] }
        : invalidFunctionReadResponse(INVALID_FUNCTION_LIST_RESPONSE);
}

function confirmedFunctionConfig(payload: unknown, expected: EdgeFunctionConfigInput): boolean {
    const response = objectRecord(payload);
    if (!response) return false;
    if (expected.verify_jwt !== undefined && response.verify_jwt !== expected.verify_jwt) return false;
    if (expected.framework !== undefined && response.framework !== expected.framework) return false;
    if (response.bytecode !== undefined && response.bytecode !== "off"
        && response.bytecode !== "auto" && response.bytecode !== "required") return false;
    if (expected.bytecode !== undefined && response.bytecode !== expected.bytecode) return false;
    if (response.compat_epoch !== undefined && projectedCompatEpoch(response.compat_epoch) === null) return false;
    const observedCompatFlags = response.compat_flags === undefined ? undefined : projectedCompatFlags(response.compat_flags);
    if (observedCompatFlags === null) return false;
    if (expected.compat_epoch !== undefined && response.compat_epoch !== expected.compat_epoch) return false;
    if (expected.compat_flags !== undefined) {
        let normalizedExpected: EdgeRuntimeCompatFlag[];
        try {
            normalizedExpected = normalizeEdgeRuntimeCompatFlags(expected.compat_flags);
        } catch {
            return false;
        }
        if (JSON.stringify(observedCompatFlags) !== JSON.stringify(normalizedExpected)) return false;
    }
    if (expected.background_routes !== undefined) {
        if (!Array.isArray(response.background_routes)) return false;
        if (JSON.stringify(response.background_routes) !== JSON.stringify(expected.background_routes)) return false;
    }
    if (expected.capabilities !== undefined
        && JSON.stringify(response.capabilities) !== JSON.stringify(expected.capabilities)) return false;
    if (expected.limits !== undefined
        && JSON.stringify(response.limits) !== JSON.stringify(expected.limits)) return false;
    return true;
}

type FunctionSourceField = "code" | "source_code" | "bundle_code";

function functionSourceCode(
    payload: unknown,
    fields: readonly FunctionSourceField[] = ["code"],
): string | null {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    const record = payload as Record<string, unknown>;
    for (const field of fields) {
        const code = record[field];
        if (typeof code === "string") return code;
    }
    return null;
}

function requestedSourceVersion(candidate: unknown): string | undefined {
    return candidate === undefined
        ? undefined
        : positiveFunctionVersion(candidate, "Function source version");
}

function functionSourceOutput(
    slug: string,
    sourceCode: string,
    output?: string,
): ReleaseControlToolResponse {
    if (!output) {
        return { content: [{ type: "text", text: JSON.stringify({ code: sourceCode }, null, 2) }] };
    }
    const outputPath = resolve(output);
    writeFileSync(outputPath, sourceCode, { flag: "wx" });
    return {
        content: [{
            type: "text",
            text: `✅ Function ${slug} source written to ${outputPath} (${Buffer.byteLength(sourceCode)} bytes)`,
        }],
    };
}

function objectRecord(candidate: unknown): Record<string, unknown> | null {
    return candidate && typeof candidate === "object" && !Array.isArray(candidate)
        ? candidate as Record<string, unknown>
        : null;
}

function edgeFunctionResourcePath(ref: unknown, slug?: unknown): string {
    const root = `/v1/projects/${projectRefPathSegment(ref, "Edge Functions")}/functions`;
    if (slug === undefined) return root;
    if (typeof slug !== "string" || !SAFE_FUNCTION_SLUG_PATTERN.test(slug)) {
        throw new Error("'slug' is invalid for Edge Functions");
    }
    return `${root}/${encodeURIComponent(slug)}`;
}

async function readFunctionSource(
    http: HttpTransport,
    request: { projectRef: unknown; slug: string; version?: unknown; output?: string },
): Promise<ReleaseControlToolResponse> {
    const sourceVersion = requestedSourceVersion(request.version);
    const resourcePath = edgeFunctionResourcePath(request.projectRef, request.slug);
    const sourcePath = sourceVersion === undefined
        ? `${resourcePath}/source`
        : `${resourcePath}/versions/${encodeURIComponent(sourceVersion)}`;
    const response = await http.get(sourcePath);
    if (!response.ok) return invalidFunctionReadResponse(`❌ Failed (${response.status})`);
    const sourceCode = functionSourceCode(
        response.data,
        sourceVersion === undefined ? ["code"] : ["source_code", "bundle_code"],
    );
    return sourceCode === null
        ? invalidFunctionReadResponse(INVALID_FUNCTION_SOURCE_RESPONSE)
        : functionSourceOutput(request.slug, sourceCode, request.output);
}

interface FunctionMutationExpectation {
    operation: "edge_functions.deploy" | "edge_functions.deploy_bundle" | "edge_functions.activate";
    projectRef: string;
    slug: string;
    expectedActiveVersion: string;
    expectedActivationId: string;
    targetVersion?: string;
    config?: EdgeFunctionConfigInput;
}

interface ConfirmedFunctionMutation {
    activeVersion: string;
    activationId: string;
    verifyJwt: boolean;
    bytecode?: EdgeFunctionConfigInput["bytecode"];
    compatEpoch?: number;
    compatFlags?: EdgeRuntimeCompatFlag[];
    framework?: EdgeFunctionConfigInput["framework"];
    capabilities?: EdgeFunctionConfigInput["capabilities"];
    limits?: EdgeFunctionConfigInput["limits"];
}

function mutationIdentityMatches(
    receipt: Record<string, unknown>,
    expectation: FunctionMutationExpectation,
): boolean {
    return receipt.success === true
        && receipt.project_ref === expectation.projectRef
        && receipt.slug === expectation.slug
        && receipt.previous_active_version === expectation.expectedActiveVersion
        && receipt.expected_activation_id === expectation.expectedActivationId;
}

async function readFunctionIdentity(
    http: HttpTransport,
    projectRef: string,
    slug: string,
): Promise<ReleaseControlToolResponse> {
    const resourcePath = edgeFunctionResourcePath(projectRef, slug);
    const response = await http.get(`${resourcePath}/config`);
    if (!response.ok) {
        return releaseControlFailure("edge_functions.get_config", "HTTP_ERROR", response.status);
    }
    const identity = projectedFunctionIdentity(response.data, projectRef, slug);
    return identity
        ? { content: [{ type: "text", text: JSON.stringify(identity, null, 2) }] }
        : releaseControlFailure("edge_functions.get_config", "INVALID_RESPONSE", response.status);
}

async function databaseDeployCapabilities(
    http: HttpTransport,
    target: {
        projectRef: string;
        slug: string;
        expectedActiveVersion: string;
        expectedActivationId: string;
    },
    secret: string,
    projectApi: boolean | undefined,
    base: EdgeFunctionConfigInput["capabilities"],
): Promise<NonNullable<EdgeFunctionConfigInput["capabilities"]>> {
    if (base === undefined && target.expectedActiveVersion !== "absent") {
        const response = await http.get(`${edgeFunctionResourcePath(target.projectRef, target.slug)}/config`, { maxJsonBytes: 128 * 1024 });
        const current = response.ok && projectedFunctionIdentity(response.data, target.projectRef, target.slug);
        if (!current) throw new Error("Could not read the current Function configuration for '--database-secret'");
        if (current.active_version !== target.expectedActiveVersion || current.activation_id !== target.expectedActivationId) {
            throw new Error("Function activation changed. Run 'edge_functions list' before deploying again.");
        }
        base = current.capabilities;
    }
    const { secrets = [], outbound_hosts, bindings, background } = base ?? {};
    const selectedBindings = projectApi === true
        ? [...new Set([...(bindings ?? ["pgredis"]), "project_api"])]
        : projectApi === false ? bindings?.filter((name) => name !== "project_api") : bindings;
    return {
        secrets: [...new Set([...secrets, secret])],
        ...(outbound_hosts === undefined ? {} : { outbound_hosts }),
        ...(selectedBindings === undefined ? {} : { bindings: selectedBindings }),
        ...(background === undefined ? {} : { background }),
    };
}

async function updateFunctionConfiguration(
    http: HttpTransport,
    request: {
        projectRef: string;
        slug: string;
        expectedActivationId: string;
        config: EdgeFunctionConfigInput;
    },
): Promise<ReleaseControlToolResponse> {
    const response = await http.patchReleaseMutation(
        `${edgeFunctionResourcePath(request.projectRef, request.slug)}/config`,
        { ...request.config, expected_activation_id: request.expectedActivationId },
    );
    if (!response.ok) return releaseControlMutationFailure("edge_functions.config", response);
    const confirmed = confirmedFunctionConfigMutation(response.data, request);
    return confirmed
        ? releaseControlSuccess("edge_functions.config", confirmed)
        : releaseControlFailure("edge_functions.config", "OUTCOME_UNKNOWN", response.status);
}

async function deleteFunction(
    http: HttpTransport,
    request: { projectRef: string; slug: string; expectedActivationId: string },
): Promise<ReleaseControlToolResponse> {
    const response = await http.deleteReleaseMutation(
        edgeFunctionResourcePath(request.projectRef, request.slug),
        { expected_activation_id: request.expectedActivationId },
    );
    if (!response.ok) return releaseControlMutationFailure("edge_functions.delete", response);
    const confirmed = confirmedFunctionDeletion(response.data, request);
    return confirmed
        ? releaseControlSuccess("edge_functions.delete", confirmed)
        : releaseControlFailure("edge_functions.delete", "OUTCOME_UNKNOWN", response.status);
}

function validReceiptVersion(activeVersion: unknown): activeVersion is string {
    return typeof activeVersion === "string"
        && POSITIVE_FUNCTION_VERSION_PATTERN.test(activeVersion)
        && Number.isSafeInteger(Number(activeVersion));
}

function confirmedMutationVersion(
    receipt: Record<string, unknown>,
    config: Record<string, unknown>,
    expectation: FunctionMutationExpectation,
): string | null {
    const activeVersion = receipt.active_version;
    // `config.version` is not present in every historical Management API deployment snapshot.
    // The top-level version/active_version pair is still CAS-bound, so accept an omitted config
    // version while continuing to reject any contradictory value (issue: false OUTCOME_UNKNOWN).
    const configVersion = config.version;
    if (!validReceiptVersion(activeVersion)
        || receipt.version !== activeVersion
        || (configVersion !== undefined && configVersion !== activeVersion)
        || (expectation.targetVersion !== undefined && activeVersion !== expectation.targetVersion)) {
        return null;
    }
    return activeVersion;
}

function confirmedFunctionMutation(
    expectation: FunctionMutationExpectation,
    payload: unknown,
): ConfirmedFunctionMutation | null {
    const receipt = objectRecord(payload);
    const config = objectRecord(receipt?.config);
    if (!receipt || !config || !mutationIdentityMatches(receipt, expectation)) return null;
    const activeVersion = confirmedMutationVersion(receipt, config, expectation);
    const activationId = receipt.activation_id;
    if (activeVersion === null
        || !validCommittedActivationId(activationId)
        || config.activation_id !== activationId
        || typeof config.verify_jwt !== "boolean"
        || !confirmedFunctionConfig(config, expectation.config ?? {})) return null;
    const framework = config.framework;
    if (framework !== undefined
        && (typeof framework !== "string" || !FUNCTION_FRAMEWORKS.includes(framework as FunctionFramework))) {
        return null;
    }
    return {
        activeVersion,
        activationId,
        verifyJwt: config.verify_jwt,
        ...(config.bytecode === undefined ? {} : { bytecode: config.bytecode as EdgeFunctionConfigInput["bytecode"] }),
        ...(config.compat_epoch === undefined ? {} : { compatEpoch: config.compat_epoch as number }),
        ...(config.compat_flags === undefined ? {} : { compatFlags: config.compat_flags as EdgeRuntimeCompatFlag[] }),
        ...(framework === undefined ? {} : { framework: framework as FunctionFramework }),
        ...(config.capabilities === undefined ? {} : { capabilities: config.capabilities as EdgeFunctionConfigInput["capabilities"] }),
        ...(config.limits === undefined ? {} : { limits: config.limits as EdgeFunctionConfigInput["limits"] }),
    };
}

function functionMutationResponse(
    expectation: FunctionMutationExpectation,
    response: HttpResult<unknown>,
): ReleaseControlToolResponse {
    if (!response.ok) return releaseControlMutationFailure(expectation.operation, response);
    const confirmed = confirmedFunctionMutation(expectation, response.data);
    if (!confirmed) {
        return releaseControlFailure(expectation.operation, "OUTCOME_UNKNOWN", response.status);
    }
    return releaseControlSuccess(expectation.operation, {
        project_ref: expectation.projectRef,
        slug: expectation.slug,
        previous_active_version: expectation.expectedActiveVersion,
        expected_activation_id: expectation.expectedActivationId,
        activation_id: confirmed.activationId,
        active_version: confirmed.activeVersion,
        version: confirmed.activeVersion,
        verify_jwt: confirmed.verifyJwt,
        ...(confirmed.bytecode === undefined ? {} : { bytecode: confirmed.bytecode }),
        ...(confirmed.compatEpoch === undefined ? {} : { compat_epoch: confirmed.compatEpoch }),
        ...(confirmed.compatFlags === undefined ? {} : { compat_flags: confirmed.compatFlags }),
        ...(confirmed.framework === undefined ? {} : { framework: confirmed.framework }),
        ...(confirmed.capabilities === undefined ? {} : { capabilities: confirmed.capabilities }),
        ...(confirmed.limits === undefined ? {} : { limits: confirmed.limits }),
    });
}

interface FunctionActivationTarget {
    projectRef: string;
    functionSlug: string;
    version: string;
    expectedActiveVersion: string;
    expectedActivationId: string;
}

function readOnlyActivationResult(): ReleaseControlToolResponse {
    return {
        isError: true,
        content: [{ type: "text", text: "⚠️ Edge Function activation blocked in read-only mode." }],
    };
}

function functionActivationTarget(args: Record<string, unknown>): FunctionActivationTarget {
    const projectRef = typeof args.ref === "string" ? args.ref.trim() : "";
    const functionSlug = typeof args.slug === "string" ? args.slug.trim() : "";
    const version = positiveFunctionVersion(args.version, "Function activation version");
    projectRefPathSegment(projectRef, "Edge Function activation");
    if (!SAFE_FUNCTION_SLUG_PATTERN.test(functionSlug)) throw new Error("'slug' is invalid for 'activate'");
    const expectedActiveVersion = requiredExpectedActiveVersion(args, "activate");
    const expectedActivationId = requiredExpectedActivationId(args, "activate");
    return { projectRef, functionSlug, version, expectedActiveVersion, expectedActivationId };
}

function requiredExpectedActiveVersion(args: Record<string, unknown>, action: string): string {
    const expected = args["expected-active-version"];
    if (expected === undefined) {
        const autoCasHint = ["deploy", "deploy_bundle"].includes(action)
            ? " (or pass --auto-cas to resolve automatically)"
            : "";
        throw new Error(`'--expected-active-version' required for '${action}'${autoCasHint}`);
    }
    const parsed = parseExpectedActiveVersion(expected);
    if (typeof parsed !== "string") throw new Error("Expected active version is invalid");
    return parsed;
}

function requiredExpectedActivationId(args: Record<string, unknown>, action: string): string {
    const expected = args["expected-activation-id"];
    if (expected === undefined) {
        const autoCasHint = ["deploy", "deploy_bundle", "config", "delete"].includes(action)
            ? " (or pass --auto-cas to resolve automatically)"
            : "";
        throw new Error(`'--expected-activation-id' required for '${action}'${autoCasHint}`);
    }
    if (!validObservedActivationId(expected)) {
        throw new Error("Expected activation ID must be a canonical UUID or 'legacy'");
    }
    return expected;
}

async function resolveAutoCasExpectation(
    http: HttpTransport,
    projectRef: string,
    slug: string,
): Promise<{ expectedActiveVersion: string; expectedActivationId: string }> {
    projectRefPathSegment(projectRef, "Edge Function");
    if (!SAFE_FUNCTION_SLUG_PATTERN.test(slug)) {
        throw new Error("'slug' is invalid");
    }
    const res = await http.get(`${edgeFunctionResourcePath(projectRef, slug)}/config`);
    if (res.status === 404) {
        return { expectedActiveVersion: "absent", expectedActivationId: LEGACY_FUNCTION_ACTIVATION_ID };
    }
    if (!res.ok) {
        throw new Error(`Failed to fetch current Edge Function config for '${slug}' (HTTP ${res.status})`);
    }
    const data = res.data && typeof res.data === "object" && !Array.isArray(res.data)
        ? res.data as Record<string, unknown>
        : {};
    const activeVersion = data.active_version;
    const activationId = data.activation_id;
    return {
        expectedActiveVersion: typeof activeVersion === "number" || typeof activeVersion === "string"
            ? String(activeVersion)
            : "absent",
        expectedActivationId: typeof activationId === "string" && activationId.trim()
            ? activationId.trim()
            : LEGACY_FUNCTION_ACTIVATION_ID,
    };
}

async function activateFunctionVersion(
    http: HttpTransport,
    args: Record<string, unknown>,
    readOnly = false,
): Promise<ReleaseControlToolResponse> {
    if (readOnly) return readOnlyActivationResult();
    const unsupported = Object.keys(args).filter((name) => !FUNCTION_ACTIVATION_ARGUMENTS.has(name));
    if (unsupported.length > 0) throw new Error(`'${unsupported[0]}' is not supported for 'activate'`);
    const { projectRef, functionSlug, version, expectedActiveVersion, expectedActivationId } = functionActivationTarget(args);
    const endpoint = edgeFunctionResourcePath(projectRef, functionSlug)
        + `/versions/${encodeURIComponent(version)}/activate`;
    return functionMutationResponse({
        operation: "edge_functions.activate",
        projectRef,
        slug: functionSlug,
        expectedActiveVersion,
        expectedActivationId,
        targetVersion: version,
    }, await http.postReleaseMutation(endpoint, {
        expected_active_version: expectedActiveVersion,
        expected_activation_id: expectedActivationId,
    }));
}

export function registerAdvancedTools(
    server: ToolServer,
    http: HttpTransport,
    environment: NodeJS.ProcessEnv = process.env,
    options: {
        readOnly?: boolean;
        projectRef?: string;
        cwd?: string;
        readStdin?: () => Promise<string>;
        promptSecret?: (question: string) => Promise<string>;
    } = {},
): void {
    const defaultRef = options.projectRef;

    // ═══ Edge Functions (8→1) ═══
    registerTool(server,
        "edge_functions",
        `Edge Function management (Bun-native serverless). Source deploys are bundled; verified prebuilt artifacts stay byte-exact.
Actions: list, get_config, deploy, deploy_bundle, deploy_manifest, config, source, activate, delete, check, scaffold`,
        {
            action: withDescription(stringEnum(["list", "get_config", "deploy", "deploy_bundle", "deploy_manifest", "config", "source", "activate", "delete", "check", "scaffold"]), "Action"),
            ref: optional(Type.String(), "Project ref (not used by scaffold)"),
            slug: optional(Type.String(), "[get_config/deploy/deploy_bundle/config/source/activate/delete/check] Function name"),
            version: withDescription(functionVersionSchema, "[source/activate] Existing immutable Function version; source requires a positive version"),
            code: optional(Type.String(), "[deploy/check] Function source code (TypeScript)"),
            path: optional(Type.String(), "[deploy/check] Source path; [scaffold] optional target directory"),
            "prebundled-path": optional(
                Type.String(),
                "[deploy] Prebuilt runtime bundle to upload without rebuilding; requires expected-sha256",
            ),
            "expected-sha256": optional(
                Type.String({ pattern: SHA256_HEX_PATTERN.source, minLength: 64, maxLength: 64 }),
                "[deploy] Required lowercase SHA-256 of the exact prebundled-path bytes",
            ),
            "database-secret": optional(Type.String(), "[deploy] Bind an APP_*_DATABASE_URL project secret by name"),
            "project-api": optional(Type.Boolean(), "[deploy] With database-secret, explicitly grant or revoke project API access (includes the service-role key)"),
            output: optional(Type.String(), "[source] Write source to this local file instead of stdout; the file must not already exist"),
            files: optional(functionFilesSchema, "[deploy_bundle] File map as a JSON object: { 'index.ts': '...', '_shared/x.ts': '...' }"),
            "bundle-dir": optional(Type.String(), "[deploy_bundle] Local self-contained UTF-8 bundle directory; excludes node_modules, .git, AppleDouble, symlinks, and special files"),
            entrypoint: optional(Type.String(), "[deploy_bundle] Entrypoint file (default: index.ts)"),
            minify: optional(Type.Boolean(), "[deploy/deploy_bundle] Minify bundle"),
            aot: optional(Type.Boolean(), "[deploy] Experimental: execute trusted local Elysia initialization to precompile before uploading; off by default"),
            "aot-entry": optional(Type.String(), "[deploy --aot] Module exporting the Elysia app (defaults to path)"),
            verify_jwt: optional(Type.Boolean(), "[deploy/deploy_bundle/config] Set JWT verification for this function"),
            bytecode: optional(withDescription(stringEnum(["off", "auto", "required"]), "[deploy/deploy_bundle/config] Generate Bun bytecode during Edge Runtime preheat")),
            compat_epoch: optional(
                Type.Integer({ minimum: 1, maximum: MAX_EDGE_RUNTIME_COMPAT_EPOCH }),
                "[deploy/deploy_bundle/config] Edge Runtime integer compatibility epoch (>= 1)",
            ),
            compat_flags: withDescription(
                compatFlagsSchema,
                "[deploy/deploy_bundle/config] Edge Runtime bidirectional compatibility flags; pass comma-separated or JSON array in CLI",
            ),
            background_routes: withDescription(backgroundRoutesSchema, "[deploy/deploy_bundle/config] Background route paths; pass comma-separated or JSON array in CLI"),
            framework: optional(withDescription(stringEnum(["fetch", "elysia", "hono", "sveltekit-function"]), "[deploy/deploy_bundle/config/scaffold] Fetch framework adapter profile")),
            capabilities: optional(functionCapabilitiesSchema, "[deploy/deploy_bundle/config] Host capabilities: secrets, outbound_hosts, bindings, background"),
            limits: optional(functionLimitsSchema, "[deploy/deploy_bundle/config] Execution limits in milliseconds/bytes"),
            max_request_body_bytes: optional(
                Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
                "[deploy/deploy_bundle/config] Max inbound request body size in bytes",
            ),
            max_body_size_mb: optional(
                Type.Integer({ minimum: 1, maximum: 10240 }),
                "[deploy/deploy_bundle/config] Max inbound request body size in MiB (convenience shorthand)",
            ),
            "expected-active-version": withDescription(
                expectedActiveVersionSchema,
                "[deploy/deploy_bundle/activate] Required current active version, or 'absent' when none exists",
            ),
            "expected-activation-id": withDescription(
                expectedActivationIdSchema,
                "[deploy/deploy_bundle/config/activate/delete] Required activation ID from list, or 'legacy' for a new or legacy function",
            ),
            "auto-cas": optional(
                Type.Boolean(),
                "[deploy/deploy_bundle/config/delete] Automatically resolve current active version and activation ID before mutating",
            ),
            manifest: optional(Type.String(), "[deploy_manifest] JSON release manifest path"),
            cwd: optional(Type.String(), "[deploy_manifest] Project directory that relative entrypoints resolve against"),
            "bundles-dir": optional(Type.String(), "[deploy_manifest] Directory containing prebuilt <slug>.js files"),
            atomic: optional(Type.Boolean(), "[deploy_manifest] Required atomic project release publication"),
            "allow-remove": optional(Type.Boolean(), "[deploy_manifest] Confirm dropping active members omitted from the manifest"),
            "mutation-id": optional(Type.String(), "[deploy_manifest] Release mutation correlation UUIDv4"),
        },
        async (rawArgs) => {
            const args = rawArgs.action === "scaffold" || rawArgs.action === "check" || rawArgs.ref !== undefined || !defaultRef
                ? rawArgs
                : { ...rawArgs, ref: defaultRef };
            // AOT imports trusted application code, so block it before any local execution.
            if (args.aot === true && options.readOnly) {
                return {
                    isError: true,
                    content: [{ type: "text" as const, text: "⚠️ Edge Function AOT deployment blocked in read-only mode." }],
                };
            }
            validateFunctionAot(args);
            const databaseSecret = databaseSecretName(args.action, args["database-secret"], args["project-api"]);
            if (args.action === "activate") return activateFunctionVersion(http, args, options.readOnly);
            if (args.action === "deploy_manifest") return deployFunctionManifest(http, args, options);
            if (args.action === "scaffold") {
                return { content: [{ type: "text" as const, text: scaffoldFunction(args.path, args.slug, args.framework) }] };
            }
            const {
                action, ref, slug, path: pathArg, output, entrypoint, minify,
                verify_jwt, bytecode, compat_epoch, compat_flags, background_routes, framework, capabilities, limits,
                max_request_body_bytes, max_body_size_mb,
            } = args;
            rejectActionSpecificFlags(action, args);
            const autoCas = args["auto-cas"] === true;
            if (autoCas) {
                if (!["deploy", "deploy_bundle", "config", "delete"].includes(action)) {
                    throw new Error(`'--auto-cas' is not supported for '${action}'`);
                }
                if (args["expected-active-version"] !== undefined || args["expected-activation-id"] !== undefined) {
                    throw new Error("'--auto-cas' cannot be combined with explicit CAS expectations");
                }
            }
            const autoCasExpectation = autoCas
                ? (() => {
                    if (typeof ref !== "string" || !ref.trim()) throw new Error(`'ref' required for '${action}'`);
                    if (typeof slug !== "string" || !slug.trim()) throw new Error(`'slug' required for '${action}'`);
                    return resolveAutoCasExpectation(http, ref.trim(), slug.trim());
                })()
                : null;
            const resolvedAutoCas = autoCasExpectation ? await autoCasExpectation : null;
            const expectedActiveVersion = resolvedAutoCas
                ? resolvedAutoCas.expectedActiveVersion
                : (action === "deploy" || action === "deploy_bundle"
                    ? requiredExpectedActiveVersion(args, action)
                    : undefined);
            const expectedActivationId = resolvedAutoCas
                ? resolvedAutoCas.expectedActivationId
                : (FUNCTION_IDENTITY_MUTATIONS.has(action)
                    ? requiredExpectedActivationId(args, action)
                    : undefined);
            let code = args.code;
            const need: <T>(field: string, value: T) => asserts value is NonNullable<T> = (field, value) => {
                if (value === undefined || value === null || value === "") throw new Error(`'${field}' required for '${action}'`);
            };

            let text: string;

            const resolvedMaxRequestBodyBytes = max_request_body_bytes !== undefined
                ? max_request_body_bytes
                : (max_body_size_mb !== undefined ? max_body_size_mb * 1024 * 1024 : undefined);
            const resolvedLimits = limits !== undefined || resolvedMaxRequestBodyBytes !== undefined
                ? {
                    ...(limits !== undefined ? limits : {}),
                    ...(resolvedMaxRequestBodyBytes !== undefined ? { max_request_body_bytes: resolvedMaxRequestBodyBytes } : {}),
                }
                : undefined;

            const functionConfig = (): EdgeFunctionConfigInput => ({
                ...(typeof verify_jwt === "boolean" ? { verify_jwt } : {}),
                ...(bytecode === undefined ? {} : { bytecode }),
                ...(compat_epoch === undefined ? {} : { compat_epoch }),
                ...(Array.isArray(compat_flags) ? { compat_flags } : {}),
                ...(Array.isArray(background_routes) ? { background_routes } : {}),
                ...(framework === undefined ? {} : { framework }),
                ...(capabilities === undefined ? {} : { capabilities }),
                ...(resolvedLimits === undefined ? {} : { limits: resolvedLimits }),
            });

            const hasFunctionConfig = () => Object.keys(functionConfig()).length > 0;

            const checkSyntax = async (sourceCode: string): Promise<{ ok: boolean; err?: string }> => {
                const tmpDir = mkdtempSync(join(tmpdir(), "supacloud-edge-check-"));
                const tmpFile = join(tmpDir, "index.ts");
                writeFileSync(tmpFile, sourceCode);
                try {
                    if (/@ts-(?:ignore|nocheck|expect-error)\b/.test(sourceCode)) {
                        const { scanProductionSource } = await import("@supacloud/compiler");
                        const suppression = (await scanProductionSource({ rootDir: tmpDir, include: ["index.ts"] }))
                            .find((diagnostic) => diagnostic.code === "source-type-suppression");
                        if (suppression) {
                            return {
                                ok: false,
                                err: `Vibecoding guardrail violation: Type suppression directive at line ${suppression.line} is disallowed in Edge Functions. Please fix the underlying type mismatch instead of suppressing it.`,
                            };
                        }
                    }
                    await runBunBuild([tmpFile, "--external", "*"]);
                    return { ok: true };
                } catch (error: unknown) {
                    const stdout = typeof error === "object" && error !== null && "stdout" in error
                        && typeof error.stdout === "string" ? error.stdout : "";
                    const stderr = typeof error === "object" && error !== null && "stderr" in error
                        && typeof error.stderr === "string" ? error.stderr : "";
                    const message = error instanceof Error ? error.message : String(error);
                    return { ok: false, err: `${stdout}\n${stderr || message}` };
                } finally {
                    rmSync(tmpDir, { recursive: true, force: true });
                }
            };

            if (action === "check" && pathArg && !code) {
                try {
                    code = await bundleEdgeFunctionPath(pathArg);
                } catch (error: unknown) {
                    const message = error instanceof Error ? error.message : String(error);
                    throw new Error(`Failed to bundle/read path ${pathArg}: ${message}`);
                }
            }

            switch (action) {
                case "list":
                    need("ref", ref);
                    return functionListResponse(await http.get(edgeFunctionResourcePath(ref)));
                case "get_config":
                    need("ref", ref);
                    need("slug", slug);
                    return readFunctionIdentity(http, ref, slug);
                case "check":
                    need("code (or path)", code);
                    const checkRes = await checkSyntax(code);
                    if (checkRes.ok) {
                        text = `✅ Syntax check passed for function`;
                    } else {
                        text = `❌ Syntax check failed:\n${checkRes.err}`;
                    }
                    break;
                case "deploy":
                    need("ref", ref);
                    need("slug", slug);
                    need("expected-active-version", expectedActiveVersion);
                    need("expected-activation-id", expectedActivationId);
                    const target = { projectRef: ref, slug, expectedActiveVersion, expectedActivationId };
                    const deployConfig = functionConfig();
                    if (databaseSecret !== undefined) {
                        deployConfig.capabilities = await databaseDeployCapabilities(
                            http, target, databaseSecret, args["project-api"], capabilities,
                        );
                    }
                    const deployCode = await preparedDeployCode(args);
                    if (!deployCode.prebundled) {
                        const deployCheck = await checkSyntax(deployCode.code);
                        if (!deployCheck.ok) {
                            text = `❌ Deployment aborted. Syntax check failed:\n${deployCheck.err}`;
                            break;
                        }
                    }
                    const deploymentResponse = await http.postReleaseMutation(edgeFunctionResourcePath(ref, slug), {
                        code: deployCode.code,
                        ...(deployCode.prebundled
                            ? { prebundled: true, expected_sha256: deployCode.expectedSha256 }
                            : { minify }),
                        expected_active_version: expectedActiveVersion,
                        expected_activation_id: expectedActivationId,
                        ...deployConfig,
                    }, { timeoutMs: EDGE_FUNCTION_DEPLOY_TIMEOUT_MS });
                    return functionMutationResponse({
                        operation: "edge_functions.deploy",
                        ...target,
                        config: deployConfig,
                    }, deploymentResponse);
                case "deploy_bundle":
                    need("ref", ref);
                    need("slug", slug);
                    const deployBundleFiles = preparedBundleFiles(args);
                    const bundleResponse = await http.postReleaseMutation(`${edgeFunctionResourcePath(ref, slug)}/bundle`, {
                        files: deployBundleFiles,
                        entrypoint,
                        minify,
                        expected_active_version: expectedActiveVersion,
                        expected_activation_id: expectedActivationId,
                        ...functionConfig(),
                    }, { timeoutMs: EDGE_FUNCTION_DEPLOY_TIMEOUT_MS });
                    return functionMutationResponse({
                        operation: "edge_functions.deploy_bundle",
                        projectRef: ref,
                        slug,
                        expectedActiveVersion: expectedActiveVersion!,
                        expectedActivationId: expectedActivationId!,
                        config: functionConfig(),
                    }, bundleResponse);
                case "config":
                    need("ref", ref);
                    need("slug", slug);
                    if (!hasFunctionConfig()) {
                        throw new Error("'verify_jwt', 'bytecode', 'compat_epoch', 'compat_flags', 'background_routes', 'framework', 'capabilities', 'limits', 'max_request_body_bytes', or 'max_body_size_mb' required for 'config'");
                    }
                    return updateFunctionConfiguration(http, {
                        projectRef: ref,
                        slug,
                        expectedActivationId: expectedActivationId!,
                        config: functionConfig(),
                    });
                case "source":
                    need("ref", ref);
                    need("slug", slug);
                    return readFunctionSource(http, {
                        projectRef: ref,
                        slug,
                        version: args.version,
                        output,
                    });
                case "delete":
                    need("ref", ref);
                    need("slug", slug);
                    return deleteFunction(http, {
                        projectRef: ref,
                        slug,
                        expectedActivationId: expectedActivationId!,
                    });
                default: text = `❌ Unknown action`;
            }
            return { content: [{ type: "text" as const, text }] };
        }
    );

    // ═══ Secrets (5→1) ═══
    registerTool(server,
        "secrets",
        `Project secrets (environment variables for Edge Functions).
Actions: list, upsert, put, bulk, delete`,
        {
            action: withDescription(stringEnum(["list", "upsert", "put", "bulk", "delete"]), "Action"),
            ref: optional(Type.String(), "Project ref (defaults to linked project)"),
            secrets: withDescription(secretsSchema, "[upsert] Secret list as JSON array or KEY=VALUE,KEY2=VALUE2"),
            "from-env": withDescription(
                environmentSecretNamesSchema,
                "[upsert] Comma-separated environment variable names; values are read from the selected CLI environment",
            ),
            file: optional(Type.String(), "[bulk] Path to .dev.vars, .env, or JSON file containing secrets"),
            name: optional(Type.String(), "[put/delete] Secret name"),
        },
        async (args) => {
            const { action, secrets, name, file } = args;
            const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : defaultRef;
            if (!ref) throw new Error("'ref' is required; run `supacloud link` or pass --ref <project-ref>");
            projectRefPathSegment(ref, "Secrets");
            const environmentNames = args["from-env"] as string[] | undefined;
            let text: string;
            switch (action) {
                case "list": {
                    const response = await http.get(`/v1/projects/${ref}/secrets`, {
                        maxResponseBytes: MAX_SECRET_JSON_BYTES,
                    });
                    if (!response.ok) {
                        text = `❌ Failed (${response.status})`;
                        break;
                    }
                    const maskedSecrets = projectedMaskedSecrets(response.data);
                    text = maskedSecrets === null
                        ? INVALID_SECRET_LIST_RESPONSE
                        : JSON.stringify(maskedSecrets, null, 2);
                    break;
                }
                case "upsert": {
                    const secretsToUpsert = secretsForUpsert(secrets, environmentNames, environment);
                    text = (await http.post(`/v1/projects/${ref}/secrets`, secretsToUpsert)).ok
                        ? `✅ Updated ${secretsToUpsert.length} secrets` : `❌ Failed`;
                    break;
                }
                case "put": {
                    const secretName = typeof name === "string" ? name.trim() : "";
                    if (!secretName) throw new Error("'name' required for put (e.g. --name OPENAI_API_KEY)");
                    if (!ENVIRONMENT_SECRET_NAME_PATTERN.test(secretName)) {
                        throw new Error(`Invalid secret name '${secretName}'`);
                    }
                    if (secrets !== undefined || environmentNames !== undefined || file !== undefined) {
                        throw new Error("'secrets put' reads the value from stdin or a masked prompt; do not pass --secrets, --from-env, or --file");
                    }
                    const useStdin = options.readStdin !== undefined || !process.stdin.isTTY;
                    const rawValue = useStdin
                        ? await (options.readStdin ?? readSecretStdin)()
                        : await (options.promptSecret ?? promptSecretMasked)(`Enter value for ${secretName}: `);
                    const secretValue = rawValue.replace(/\r?\n$/, "");
                    const validated = validateAndLimitSecrets([{ name: secretName, value: secretValue }]);
                    text = (await http.post(`/v1/projects/${ref}/secrets`, validated)).ok
                        ? `✅ Updated secret ${secretName}`
                        : "❌ Failed";
                    break;
                }
                case "bulk": {
                    const fileArg = typeof file === "string" ? file.trim() : "";
                    let rawContent: string;
                    let sourceLabel: string;
                    if (fileArg) {
                        const resolvedPath = resolve(options.cwd ?? process.cwd(), fileArg);
                        if (!existsSync(resolvedPath)) {
                            throw new Error(`Secrets file not found: ${resolvedPath}`);
                        }
                        rawContent = readFileSync(resolvedPath, "utf8");
                        sourceLabel = fileArg;
                    } else {
                        const defaultDevVarsPath = resolve(options.cwd ?? process.cwd(), ".dev.vars");
                        if (options.readStdin !== undefined) {
                            rawContent = await options.readStdin();
                            sourceLabel = "<stdin>";
                        } else if (!process.stdin.isTTY) {
                            const piped = await readSecretStdin();
                            if (piped.trim().length > 0) {
                                rawContent = piped;
                                sourceLabel = "<stdin>";
                            } else if (existsSync(defaultDevVarsPath)) {
                                rawContent = readFileSync(defaultDevVarsPath, "utf8");
                                sourceLabel = ".dev.vars";
                            } else {
                                throw new Error("'file' required for bulk (pass a file path such as `supacloud secrets bulk .dev.vars`, create .dev.vars, or pipe stdin)");
                            }
                        } else if (existsSync(defaultDevVarsPath)) {
                            rawContent = readFileSync(defaultDevVarsPath, "utf8");
                            sourceLabel = ".dev.vars";
                        } else {
                            throw new Error("'file' required for bulk (pass a file path such as `supacloud secrets bulk .dev.vars`, create .dev.vars, or pipe stdin)");
                        }
                    }
                    const parsedSecrets = parseBulkSecretsContent(rawContent, sourceLabel);
                    const response = await http.post(`/v1/projects/${ref}/secrets`, parsedSecrets);
                    text = response.ok
                        ? `✅ Updated ${parsedSecrets.length} secret(s) from ${sourceLabel}: ${parsedSecrets.map((entry) => entry.name).join(", ")}`
                        : `❌ Failed (${response.status})`;
                    break;
                }
                case "delete":
                    if (!name) throw new Error("'name' required");
                    text = (await http.delete(`/v1/projects/${ref}/secrets/${name}`)).ok
                        ? `✅ Secret ${name} deleted` : `❌ Failed`;
                    break;
                default: text = `❌ Unknown action`;
            }
            return { content: [{ type: "text" as const, text }] };
        }
    );

    // ═══ Platform (metrics + backup + network + org → 1) ═══
    registerTool(server,
        "platform",
        `Platform monitoring, backups, network, and organizations.
Actions: metrics, list_backups, create_backup, network, update_network, list_orgs, get_org`,
        {
            action: withDescription(stringEnum([
                "metrics", "list_backups", "create_backup",
                "network", "update_network",
                "list_orgs", "get_org",
            ]), "Action"),
            ref: optional(Type.String(), "Project ref (for backup/network actions)"),
            slug: optional(Type.String(), "[get_org] Organization slug"),
            allowed_cidrs: optional(Type.Array(Type.String()), "[update_network] Allowed CIDRs"),
        },
        async (args) => {
            const { action, ref, slug, allowed_cidrs } = args;
            const need = (f: string, v: unknown) => { if (!v) throw new Error(`'${f}' required for '${action}'`); };
            let text: string;
            switch (action) {
                case "metrics":
                    text = JSON.stringify((await http.get("/v1/monitor/system")).data, null, 2);
                    break;
                case "list_backups":
                    need("ref", ref);
                    text = JSON.stringify((await http.get(`/v1/projects/${ref}/database/backups`)).data, null, 2);
                    break;
                case "create_backup": {
                    need("ref", ref);
                    const r = await http.post(`/v1/projects/${ref}/database/backups`);
                    text = r.ok ? `✅ Backup created\n${JSON.stringify(r.data, null, 2)}` : `❌ Failed (${r.status})`;
                    break;
                }
                case "network":
                    need("ref", ref);
                    text = JSON.stringify((await http.get(`/v1/projects/${ref}/network-restrictions`)).data, null, 2);
                    break;
                case "update_network":
                    need("ref", ref); if (!allowed_cidrs) throw new Error("'allowed_cidrs' required");
                    text = (await http.put(`/v1/projects/${ref}/network-restrictions`, { allowedCidrs: allowed_cidrs })).ok
                        ? `✅ Network restrictions updated` : `❌ Failed`;
                    break;
                case "list_orgs":
                    text = JSON.stringify((await http.get("/v1/organizations")).data, null, 2);
                    break;
                case "get_org":
                    need("slug", slug);
                    text = JSON.stringify((await http.get(`/v1/organizations/${slug}`)).data, null, 2);
                    break;
                default: text = `❌ Unknown action`;
            }
            return { content: [{ type: "text" as const, text }] };
        }
    );

    // ═══ Task Events (3→1) ═══
    registerTool(server,
        "task_events",
        `Task lifecycle webhook configuration.
Actions: register_webhook, unregister_webhook, inspect_webhook`,
        {
            action: withDescription(stringEnum(["register_webhook", "unregister_webhook", "inspect_webhook"]), "Action"),
            ref: optional(Type.String(), "Project ref (defaults to linked project)"),
            url: optional(Type.String(), "[register_webhook] HTTPS webhook URL for task lifecycle events"),
            secret: optional(Type.String(), "[register_webhook] Optional HMAC secret for webhook verification"),
        },
        async (args) => {
            const { action, url, secret } = args;
            const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : defaultRef;
            if (!ref) throw new Error("'ref' is required; run `supacloud link` or pass --ref <project-ref>");
            projectRefPathSegment(ref, "Task events");
            let text: string;
            switch (action) {
                case "register_webhook": {
                    if (!url) throw new Error("'url' is required for register_webhook");
                    const body: Record<string, unknown> = { url };
                    if (secret) body.secret = secret;
                    const r = await http.post(`/v1/projects/${ref}/task-events/webhook`, body);
                    text = r.ok
                        ? `✅ Webhook registered for project ${ref}\n${JSON.stringify(r.data, null, 2)}`
                        : `❌ Failed (${r.status}): ${JSON.stringify(r.data)}`;
                    break;
                }
                case "unregister_webhook": {
                    const r = await http.delete(`/v1/projects/${ref}/task-events/webhook`);
                    text = r.ok
                        ? `✅ Webhook unregistered for project ${ref}`
                        : `❌ Failed (${r.status}): ${JSON.stringify(r.data)}`;
                    break;
                }
                case "inspect_webhook": {
                    const r = await http.get(`/v1/projects/${ref}/task-events/webhook`);
                    text = r.ok
                        ? JSON.stringify(r.data, null, 2)
                        : `❌ Failed (${r.status}): ${JSON.stringify(r.data)}`;
                    break;
                }
                default:
                    text = `❌ Unknown action`;
            }
            return { content: [{ type: "text" as const, text }] };
        }
    );

    // ═══ Diagnostics (4→1) ═══
    registerTool(server,
        "diagnostics",
        `Platform and project diagnostics: health checks, diagnostic runs, and repair.
Actions: list_checks, run_checks, get_run, repair`,
        {
            action: withDescription(stringEnum(["list_checks", "run_checks", "get_run", "repair"]), "Action"),
            ref: optional(Type.String(), "Project ref (for project-scoped diagnostics)"),
            run_id: optional(Type.String(), "[get_run/repair] Diagnostic run ID"),
            check_id: optional(Type.String(), "[repair] Check result ID to repair"),
        },
        async (args) => {
            const { action, run_id, check_id } = args;
            const ref = typeof args.ref === "string" && args.ref.trim() ? args.ref.trim() : defaultRef;
            let text: string;
            switch (action) {
                case "list_checks": {
                    const path = ref
                        ? `/v1/projects/${ref}/diagnostics/checks`
                        : "/v1/diagnostics/checks";
                    text = JSON.stringify((await http.get(path)).data, null, 2);
                    break;
                }
                case "run_checks": {
                    const path = ref
                        ? `/v1/projects/${ref}/diagnostics/runs`
                        : "/v1/diagnostics/runs";
                    const r = await http.post(path);
                    text = r.ok
                        ? `✅ Diagnostic run started\n${JSON.stringify(r.data, null, 2)}`
                        : `❌ Failed (${r.status}): ${JSON.stringify(r.data)}`;
                    break;
                }
                case "get_run": {
                    if (!run_id) throw new Error("'run_id' is required for get_run");
                    const path = ref
                        ? `/v1/projects/${ref}/diagnostics/runs/${run_id}`
                        : `/v1/diagnostics/runs/${run_id}`;
                    text = JSON.stringify((await http.get(path)).data, null, 2);
                    break;
                }
                case "repair": {
                    if (!check_id) throw new Error("'check_id' is required for repair");
                    const path = `/v1/diagnostics/results/${check_id}/repair`;
                    const r = await http.post(path);
                    text = r.ok
                        ? `✅ Repair executed for ${check_id}\n${JSON.stringify(r.data, null, 2)}`
                        : `❌ Failed (${r.status}): ${JSON.stringify(r.data)}`;
                    break;
                }
                default:
                    text = `❌ Unknown action`;
            }
            return { content: [{ type: "text" as const, text }] };
        }
    );
}
