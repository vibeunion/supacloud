/**
 * Auth — Compound tool (15→1)
 */
import { Type } from "typebox";
import { projectRefPathSegment } from "../project-ref";
import { decodedSchema, optional, stringEnum, withDescription } from "../schema";
import type { HttpResult, HttpTransport } from "../transports/http";
import { registerTool, type ToolServer } from "../tool-server";
import {
    releaseControlFailure,
    releaseControlMutationFailure,
    releaseControlSuccess,
    type ReleaseControlToolResponse,
} from "./release-control-response";

const authConfigRecord = Type.Record(Type.String(), Type.Unknown());
const safeAuthMutationCodes = new Set([
    "AUTH_RUNTIME_APPLY_FAILED",
    "SUPAUTH_DEPENDENT_REFRESH_FAILED",
]);
const MAX_AUTH_READ_BYTES = 64 * 1024;
const MAX_OAUTH_CLIENT_READ_BYTES = 256 * 1024;
const AUTH_READ_TIMEOUT_MS = 5_000;
const USER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OAUTH_CLIENT_ID_PATTERN = /^[A-Za-z0-9._~-]{1,256}$/;
const AUTH_LINK_TYPES = ["magiclink", "recovery", "invite"] as const;
const OAUTH_CLIENT_TYPES = ["public", "confidential"] as const;
const OAUTH_TOKEN_AUTH_METHODS = ["none", "client_secret_basic", "client_secret_post"] as const;
const OAUTH_GRANT_TYPES = ["authorization_code", "refresh_token"] as const;
const OAUTH_AUTHORIZATION_PATH_MAX_LENGTH = 2_048;
const RELEASE_CANARY_CLIENT_NAME = "supacloud-release-canary";

const SAFE_USER_FIELDS = [
    "email", "phone", "created_at", "last_sign_in_at",
] as const;
const MAX_AUTH_SEARCH_LENGTH = 256;
const MAX_AUTH_EMAIL_LENGTH = 320;
const MAX_AUTH_PHONE_LENGTH = 64;
const MAX_AUTH_TIMESTAMP_LENGTH = 64;
const MAX_AUTH_REDIRECT_LENGTH = 4_096;
const MAX_AUTH_ACTION_LINK_LENGTH = 8_192;
const INVALID_FIELD = Symbol("invalid-auth-field");

function parseAuthConfig(input: string | Record<string, unknown>): unknown {
    if (typeof input !== "string") return input;
    try {
        return JSON.parse(input);
    } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        throw new Error("Invalid auth config JSON object");
    }
}

function parseStringListInput(input: string | string[]): unknown {
    if (Array.isArray(input)) {
        return input.map((item) => (typeof item === "string" ? item.trim() : item));
    }
    const trimmed = input.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[")) {
        try {
            const parsed = JSON.parse(trimmed) as unknown;
            return Array.isArray(parsed)
                ? parsed.map((item) => (typeof item === "string" ? item.trim() : item))
                : parsed;
        } catch (error) {
            if (!(error instanceof SyntaxError)) throw error;
            throw new Error("Invalid JSON string array");
        }
    }
    return trimmed.split(",").map((item) => item.trim()).filter(Boolean);
}

const authConfigSchema = decodedSchema(
    Type.Union([Type.String(), authConfigRecord]),
    authConfigRecord,
    parseAuthConfig,
);

const oauthStringListSchema = decodedSchema(
    Type.Union([Type.String(), Type.Array(Type.String())]),
    Type.Array(Type.String({ minLength: 1, maxLength: MAX_AUTH_REDIRECT_LENGTH }), { minItems: 1, maxItems: 32 }),
    parseStringListInput,
);

function safeAuthFailureFields(payload: unknown): Record<string, unknown> {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return {};
    const body = payload as Record<string, unknown>;
    const fields: Record<string, unknown> = {};
    if (typeof body.code === "string" && safeAuthMutationCodes.has(body.code)) {
        fields.code = body.code;
    }
    for (const field of ["persisted", "runtime_applied", "dependents_applied"] as const) {
        if (typeof body[field] === "boolean") fields[field] = body[field];
    }
    if (body.dependent_status === "failed" || body.dependent_status === "unknown") {
        fields.dependent_status = body.dependent_status;
    }
    if (body.runtime_mode === "local" || body.runtime_mode === "owner" || body.runtime_mode === "shared") {
        fields.runtime_mode = body.runtime_mode;
    }
    return fields;
}

function safeAuthMutationFailure(response: HttpResult<unknown>): Record<string, unknown> {
    return {
        ok: false,
        http_status: response.status,
        ...safeAuthFailureFields(response.data),
    };
}

function authMutationResult(response: HttpResult<unknown>, successMessage: string) {
    if (response.ok) {
        return { content: [{ type: "text" as const, text: successMessage }] };
    }
    return {
        isError: true,
        content: [{
            type: "text" as const,
            text: JSON.stringify(safeAuthMutationFailure(response), null, 2),
        }],
    };
}

function requiredRef(candidate: unknown): string {
    if (typeof candidate !== "string" || !candidate.trim()) {
        throw new Error("'ref' is required. Run `supacloud link` or pass --ref <project-ref>.");
    }
    return projectRefPathSegment(candidate.trim(), "Auth");
}

function optionalAuthorizationPath(candidate: unknown): string | undefined {
    if (candidate === undefined) return undefined;
    return boundedText(candidate, "authorization_path", OAUTH_AUTHORIZATION_PATH_MAX_LENGTH);
}

function oauthServerStatus(value: unknown, expectedRef: string): Record<string, unknown> | null {
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const status = value as Record<string, unknown>;
    if (status.project_ref !== expectedRef
        || typeof status.enabled !== "boolean"
        || typeof status.allow_dynamic_registration !== "boolean"
        || typeof status.issuer !== "string"
        || typeof status.signing_alg !== "string"
        || typeof status.oidc_id_token_ready !== "boolean"
        || typeof status.migration_status !== "string") return null;
    return {
        project_ref: status.project_ref,
        ...(typeof status.engine === "string" ? { engine: status.engine } : {}),
        ...(typeof status.realm === "string" ? { realm: status.realm } : {}),
        ...(typeof status.cimd_enabled === "boolean" ? { cimd_enabled: status.cimd_enabled } : {}),
        enabled: status.enabled,
        allow_dynamic_registration: status.allow_dynamic_registration,
        issuer: status.issuer,
        authorization_path: typeof status.authorization_path === "string" ? status.authorization_path : null,
        signing_alg: status.signing_alg,
        key_id: typeof status.key_id === "string" ? status.key_id : null,
        oidc_id_token_ready: status.oidc_id_token_ready,
        migration_status: status.migration_status,
    };
}

function oauthServerFailure(operation: string, response: HttpResult<unknown>) {
    return {
        isError: true,
        content: [{
            type: "text" as const,
            text: JSON.stringify({
                ok: false,
                operation,
                http_status: response.transportError || response.responseReadError ? null : response.status,
                error: response.responseReadError ? "INVALID_RESPONSE" : response.transportError ? "NETWORK_ERROR" : "HTTP_ERROR",
            }, null, 2),
        }],
    };
}

async function getOAuthServer(http: HttpTransport, ref: string) {
    const response = await http.get(`/v1/projects/${ref}/auth/oauth-server`, {
        maxJsonBytes: MAX_AUTH_READ_BYTES,
        responseTimeoutMs: AUTH_READ_TIMEOUT_MS,
    });
    if (!response.ok) return oauthServerFailure("auth.get_oauth_server", response);
    const status = oauthServerStatus(response.data, ref);
    if (!status) return oauthServerFailure("auth.get_oauth_server", { ...response, responseReadError: true });
    return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, operation: "auth.get_oauth_server", ...status }, null, 2) }] };
}

async function migrateOAuthServer(http: HttpTransport, args: Record<string, unknown>) {
    const ref = requiredRef(args.ref);
    const body: Record<string, unknown> = {
        allow_dynamic_registration: args.allow_dynamic_registration === true,
    };
    const authorizationPath = optionalAuthorizationPath(args.authorization_path);
    if (authorizationPath !== undefined) body.authorization_path = authorizationPath;
    const mutation = await http.postReleaseMutation(`/v1/projects/${ref}/auth/oauth-server/migrate`, body);
    if (!mutation.ok) return oauthServerFailure("auth.migrate_oauth_server", mutation);
    const mutationStatus = oauthServerStatus(mutation.data, ref);
    if (!mutationStatus) return oauthServerFailure("auth.migrate_oauth_server", { ...mutation, responseReadError: true });
    const read = await http.get(`/v1/projects/${ref}/auth/oauth-server`, {
        maxJsonBytes: MAX_AUTH_READ_BYTES,
        responseTimeoutMs: AUTH_READ_TIMEOUT_MS,
    });
    if (!read.ok) return oauthServerFailure("auth.migrate_oauth_server", read);
    const status = oauthServerStatus(read.data, ref);
    if (!status || status.signing_alg !== "ES256" || status.oidc_id_token_ready !== true) {
        return oauthServerFailure("auth.migrate_oauth_server", { ...read, responseReadError: true });
    }
    return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, operation: "auth.migrate_oauth_server", ...status }, null, 2) }] };
}

export interface SafeOAuthClientSummary {
    client_id: string;
    client_name: string | null;
    client_type: "public" | "confidential";
    token_endpoint_auth_method: "none" | "client_secret_basic" | "client_secret_post";
    redirect_uris: string[];
    grant_types: string[];
    response_types?: string[];
    client_uri?: string | null;
    logo_uri?: string | null;
    created_at?: string;
    updated_at?: string;
}

function requiredOAuthClientId(candidate: unknown): string {
    if (typeof candidate !== "string" || !OAUTH_CLIENT_ID_PATTERN.test(candidate.trim())) {
        throw new Error("'client_id' is required and must be a valid OAuth client identifier");
    }
    return candidate.trim();
}

function validateOAuthCallbackUri(candidate: unknown, field: string): string {
    const raw = boundedText(candidate, field, MAX_AUTH_REDIRECT_LENGTH);
    let uri: URL;
    try {
        uri = new URL(raw);
    } catch {
        throw new Error(`'${field}' must be an absolute HTTPS or port-bound loopback HTTP URL`);
    }
    const loopback = uri.hostname === "localhost"
        || uri.hostname.endsWith(".localhost")
        || uri.hostname === "127.0.0.1"
        || uri.hostname === "[::1]";
    const validScheme = uri.protocol === "https:" || (uri.protocol === "http:" && loopback && Boolean(uri.port));
    if (!validScheme || uri.username || uri.password || uri.hash) {
        throw new Error(`'${field}' must use HTTPS (or port-bound loopback HTTP) without credentials or fragment`);
    }
    return uri.toString();
}

function validateOptionalMetadataUri(candidate: unknown, field: "client_uri" | "logo_uri"): string | undefined {
    if (candidate === undefined) return undefined;
    const raw = boundedText(candidate, field, 2_048);
    let uri: URL;
    try {
        uri = new URL(raw);
    } catch {
        throw new Error(`'${field}' must be a valid HTTPS or loopback HTTP URL`);
    }
    const loopback = uri.hostname === "localhost"
        || uri.hostname.endsWith(".localhost")
        || uri.hostname === "127.0.0.1"
        || uri.hostname === "[::1]";
    if ((uri.protocol !== "https:" && !(uri.protocol === "http:" && loopback)) || uri.username || uri.password) {
        throw new Error(`'${field}' must use HTTPS (or loopback HTTP) without credentials`);
    }
    return uri.toString();
}

function parseRedirectUrisArg(args: Record<string, unknown>, required: boolean): string[] | undefined {
    const rawList = args.redirect_uris;
    const single = args.redirect_uri;
    if (rawList === undefined && single === undefined) {
        if (required) throw new Error("'redirect_uris' (or '--redirect_uri') is required");
        return undefined;
    }
    const items: unknown[] = Array.isArray(rawList)
        ? rawList
        : typeof rawList === "string"
            ? (parseStringListInput(rawList) as unknown[])
            : [single];
    if (!Array.isArray(items) || items.length === 0 || items.length > 32) {
        throw new Error("'redirect_uris' must contain 1-32 callback URLs");
    }
    const validated = items.map((item) => validateOAuthCallbackUri(item, "redirect_uris"));
    return [...new Set(validated)];
}

function parseGrantTypesArg(rawGrantTypes: unknown): Array<(typeof OAUTH_GRANT_TYPES)[number]> | undefined {
    if (rawGrantTypes === undefined) return undefined;
    const items = Array.isArray(rawGrantTypes)
        ? rawGrantTypes
        : typeof rawGrantTypes === "string"
            ? (parseStringListInput(rawGrantTypes) as unknown[])
            : null;
    if (!items || items.length === 0 || items.length > 4) {
        throw new Error(`'grant_types' must be a non-empty list of ${OAUTH_GRANT_TYPES.join(" and/or ")}`);
    }
    const allowed = new Set<string>(OAUTH_GRANT_TYPES);
    const normalized = items.map((item) => {
        if (typeof item !== "string" || !allowed.has(item)) {
            throw new Error(`Unsupported OAuth grant_type '${String(item)}'`);
        }
        return item as (typeof OAUTH_GRANT_TYPES)[number];
    });
    return [...new Set(normalized)];
}

/**
 * Project non-secret OAuth client fields only. Stored `client_secret` values
 * are intentionally omitted on list/get/update.
 */
function projectOAuthClientSummary(candidate: unknown): SafeOAuthClientSummary | null {
    if (!isRecord(candidate)) return null;
    if (typeof candidate.client_id !== "string" || !OAUTH_CLIENT_ID_PATTERN.test(candidate.client_id)) {
        return null;
    }
    const clientType = candidate.client_type;
    if (clientType !== "public" && clientType !== "confidential") return null;
    const authMethod = candidate.token_endpoint_auth_method;
    if (authMethod !== "none" && authMethod !== "client_secret_basic" && authMethod !== "client_secret_post") {
        return null;
    }
    if (!Array.isArray(candidate.redirect_uris)
        || candidate.redirect_uris.some((uri) => typeof uri !== "string" || !uri.trim())) {
        return null;
    }
    const grantTypes = Array.isArray(candidate.grant_types)
        && candidate.grant_types.every((grant) => typeof grant === "string")
        ? (candidate.grant_types as string[])
        : ["authorization_code"];

    const summary: SafeOAuthClientSummary = {
        client_id: candidate.client_id,
        client_name: typeof candidate.client_name === "string" ? candidate.client_name : null,
        client_type: clientType,
        token_endpoint_auth_method: authMethod,
        redirect_uris: candidate.redirect_uris as string[],
        grant_types: grantTypes,
    };
    if (Array.isArray(candidate.response_types) && candidate.response_types.every((r) => typeof r === "string")) {
        summary.response_types = candidate.response_types as string[];
    }
    if (typeof candidate.client_uri === "string" || candidate.client_uri === null) {
        summary.client_uri = candidate.client_uri;
    }
    if (typeof candidate.logo_uri === "string" || candidate.logo_uri === null) {
        summary.logo_uri = candidate.logo_uri;
    }
    if (typeof candidate.created_at === "string") summary.created_at = candidate.created_at;
    if (typeof candidate.updated_at === "string") summary.updated_at = candidate.updated_at;
    return summary;
}

function oauthClientsBasePath(ref: string): string {
    return `/v1/projects/${encodeURIComponent(ref)}/auth/oauth-clients`;
}

async function listBusinessOAuthClients(
    http: HttpTransport,
    args: Record<string, unknown>,
): Promise<ReleaseControlToolResponse> {
    const ref = requiredRef(args.ref);
    const response = await http.get(oauthClientsBasePath(ref), {
        maxJsonBytes: MAX_OAUTH_CLIENT_READ_BYTES,
        responseTimeoutMs: AUTH_READ_TIMEOUT_MS,
    });
    if (!response.ok) {
        return releaseControlFailure(
            "auth.oauth_clients_list",
            response.responseReadError ? "INVALID_RESPONSE" : "HTTP_ERROR",
            response.transportError ? null : response.status,
        );
    }
    if (!isRecord(response.data) || !Array.isArray(response.data.clients)) {
        return releaseControlFailure("auth.oauth_clients_list", "INVALID_RESPONSE", response.status);
    }
    const projected = response.data.clients.map(projectOAuthClientSummary);
    if (projected.some((client) => client === null)) {
        return releaseControlFailure("auth.oauth_clients_list", "INVALID_RESPONSE", response.status);
    }
    const clients = projected as SafeOAuthClientSummary[];
    if (new Set(clients.map((c) => c.client_id)).size !== clients.length) {
        return releaseControlFailure("auth.oauth_clients_list", "INVALID_RESPONSE", response.status);
    }
    return releaseControlSuccess("auth.oauth_clients_list", {
        project_ref: ref,
        clients,
    });
}

async function getBusinessOAuthClient(
    http: HttpTransport,
    args: Record<string, unknown>,
): Promise<ReleaseControlToolResponse> {
    const ref = requiredRef(args.ref);
    const id = requiredOAuthClientId(args.client_id);
    const response = await http.get(`${oauthClientsBasePath(ref)}/${encodeURIComponent(id)}`, {
        maxJsonBytes: MAX_OAUTH_CLIENT_READ_BYTES,
        responseTimeoutMs: AUTH_READ_TIMEOUT_MS,
    });
    if (!response.ok) {
        return releaseControlFailure(
            "auth.oauth_clients_get",
            response.responseReadError ? "INVALID_RESPONSE" : "HTTP_ERROR",
            response.transportError ? null : response.status,
        );
    }
    const client = projectOAuthClientSummary(response.data);
    if (!client || client.client_id !== id) {
        return releaseControlFailure("auth.oauth_clients_get", "INVALID_RESPONSE", response.status);
    }
    return releaseControlSuccess("auth.oauth_clients_get", {
        project_ref: ref,
        client,
    });
}

async function createBusinessOAuthClient(
    http: HttpTransport,
    args: Record<string, unknown>,
): Promise<ReleaseControlToolResponse> {
    const ref = requiredRef(args.ref);
    const redirectUris = parseRedirectUrisArg(args, true)!;
    const clientName = args.client_name !== undefined
        ? boundedText(args.client_name, "client_name", 255)
        : undefined;
    if (clientName === RELEASE_CANARY_CLIENT_NAME) {
        throw new Error(
            `'${RELEASE_CANARY_CLIENT_NAME}' is reserved for release canary probes; use 'supacloud oauth_clients' instead`,
        );
    }
    const clientType = args.client_type === undefined ? "public" : args.client_type;
    if (clientType !== "public" && clientType !== "confidential") {
        throw new Error("'client_type' must be 'public' or 'confidential'");
    }
    const defaultAuthMethod = clientType === "public" ? "none" : "client_secret_basic";
    const authMethod = args.token_endpoint_auth_method === undefined
        ? defaultAuthMethod
        : args.token_endpoint_auth_method;
    if (authMethod !== "none" && authMethod !== "client_secret_basic" && authMethod !== "client_secret_post") {
        throw new Error("'token_endpoint_auth_method' must be 'none', 'client_secret_basic', or 'client_secret_post'");
    }
    if ((clientType === "public") !== (authMethod === "none")) {
        throw new Error("Public OAuth clients must use token_endpoint_auth_method='none'; confidential clients must use client_secret_basic or client_secret_post");
    }
    const grantTypes = parseGrantTypesArg(args.grant_types);
    const clientUri = validateOptionalMetadataUri(args.client_uri, "client_uri");
    const logoUri = validateOptionalMetadataUri(args.logo_uri, "logo_uri");

    const body: Record<string, unknown> = {
        redirect_uris: redirectUris,
        client_type: clientType,
        token_endpoint_auth_method: authMethod,
        ...(grantTypes ? { grant_types: grantTypes } : {}),
        ...(clientName ? { client_name: clientName } : {}),
        ...(clientUri ? { client_uri: clientUri } : {}),
        ...(logoUri ? { logo_uri: logoUri } : {}),
    };

    const mutation = await http.postReleaseMutation(oauthClientsBasePath(ref), body);
    if (!mutation.ok) {
        return releaseControlMutationFailure("auth.oauth_clients_create", mutation, { project_ref: ref });
    }
    const createdSummary = projectOAuthClientSummary(mutation.data);
    if (!createdSummary) {
        return releaseControlFailure("auth.oauth_clients_create", "OUTCOME_UNKNOWN", mutation.status, { project_ref: ref });
    }
    const issuedSecret = clientType === "confidential" && isRecord(mutation.data)
        && typeof mutation.data.client_secret === "string" && mutation.data.client_secret.length > 0
        ? mutation.data.client_secret
        : undefined;
    if (clientType === "confidential" && !issuedSecret) {
        return releaseControlFailure("auth.oauth_clients_create", "OUTCOME_UNKNOWN", mutation.status, { project_ref: ref });
    }

    const readback = await http.get(`${oauthClientsBasePath(ref)}/${encodeURIComponent(createdSummary.client_id)}`, {
        maxJsonBytes: MAX_OAUTH_CLIENT_READ_BYTES,
        responseTimeoutMs: AUTH_READ_TIMEOUT_MS,
    });
    const verified = readback.ok ? projectOAuthClientSummary(readback.data) : null;
    if (!verified
        || verified.client_id !== createdSummary.client_id
        || verified.client_type !== clientType
        || verified.token_endpoint_auth_method !== authMethod
        || !redirectUris.every((uri) => verified.redirect_uris.includes(uri))) {
        return releaseControlFailure("auth.oauth_clients_create", "OUTCOME_UNKNOWN", mutation.status, {
            project_ref: ref,
            client_id: createdSummary.client_id,
        });
    }

    return releaseControlSuccess("auth.oauth_clients_create", {
        project_ref: ref,
        client: verified,
        ...(issuedSecret ? { client_secret: issuedSecret } : {}),
    });
}

async function updateBusinessOAuthClient(
    http: HttpTransport,
    args: Record<string, unknown>,
): Promise<ReleaseControlToolResponse> {
    const ref = requiredRef(args.ref);
    const id = requiredOAuthClientId(args.client_id);
    const redirectUris = parseRedirectUrisArg(args, false);
    const clientName = args.client_name !== undefined
        ? boundedText(args.client_name, "client_name", 255)
        : undefined;
    if (clientName === RELEASE_CANARY_CLIENT_NAME) {
        throw new Error(`'${RELEASE_CANARY_CLIENT_NAME}' is reserved for release canary probes`);
    }
    const authMethod = args.token_endpoint_auth_method;
    if (authMethod !== undefined
        && authMethod !== "none"
        && authMethod !== "client_secret_basic"
        && authMethod !== "client_secret_post") {
        throw new Error("'token_endpoint_auth_method' must be 'none', 'client_secret_basic', or 'client_secret_post'");
    }
    const grantTypes = parseGrantTypesArg(args.grant_types);
    const clientUri = validateOptionalMetadataUri(args.client_uri, "client_uri");
    const logoUri = validateOptionalMetadataUri(args.logo_uri, "logo_uri");

    const body: Record<string, unknown> = {
        ...(redirectUris !== undefined ? { redirect_uris: redirectUris } : {}),
        ...(clientName !== undefined ? { client_name: clientName } : {}),
        ...(authMethod !== undefined ? { token_endpoint_auth_method: authMethod } : {}),
        ...(grantTypes !== undefined ? { grant_types: grantTypes } : {}),
        ...(clientUri !== undefined ? { client_uri: clientUri } : {}),
        ...(logoUri !== undefined ? { logo_uri: logoUri } : {}),
    };
    if (Object.keys(body).length === 0) {
        throw new Error("oauth_clients_update requires at least one field to update (e.g. --redirect_uris, --client_name)");
    }

    const clientPath = `${oauthClientsBasePath(ref)}/${encodeURIComponent(id)}`;
    const mutation = await http.putReleaseMutation(clientPath, body);
    if (!mutation.ok) {
        return releaseControlMutationFailure("auth.oauth_clients_update", mutation, {
            project_ref: ref,
            client_id: id,
        });
    }
    const updatedSummary = projectOAuthClientSummary(mutation.data);
    if (!updatedSummary || updatedSummary.client_id !== id) {
        return releaseControlFailure("auth.oauth_clients_update", "OUTCOME_UNKNOWN", mutation.status, {
            project_ref: ref,
            client_id: id,
        });
    }

    const readback = await http.get(clientPath, {
        maxJsonBytes: MAX_OAUTH_CLIENT_READ_BYTES,
        responseTimeoutMs: AUTH_READ_TIMEOUT_MS,
    });
    const verified = readback.ok ? projectOAuthClientSummary(readback.data) : null;
    const redirectsMatch = redirectUris === undefined
        || (verified !== null
            && verified.redirect_uris.length === redirectUris.length
            && redirectUris.every((uri) => verified.redirect_uris.includes(uri)));
    const nameMatches = clientName === undefined || verified?.client_name === clientName;
    const authMethodMatches = authMethod === undefined || verified?.token_endpoint_auth_method === authMethod;
    if (!verified || verified.client_id !== id || !redirectsMatch || !nameMatches || !authMethodMatches) {
        return releaseControlFailure("auth.oauth_clients_update", "OUTCOME_UNKNOWN", mutation.status, {
            project_ref: ref,
            client_id: id,
        });
    }

    return releaseControlSuccess("auth.oauth_clients_update", {
        project_ref: ref,
        client: verified,
    });
}

async function deleteBusinessOAuthClient(
    http: HttpTransport,
    args: Record<string, unknown>,
): Promise<ReleaseControlToolResponse> {
    const ref = requiredRef(args.ref);
    const id = requiredOAuthClientId(args.client_id);
    const clientPath = `${oauthClientsBasePath(ref)}/${encodeURIComponent(id)}`;

    const before = await http.get(clientPath, {
        maxJsonBytes: MAX_OAUTH_CLIENT_READ_BYTES,
        responseTimeoutMs: AUTH_READ_TIMEOUT_MS,
    });
    if (!before.ok) {
        return releaseControlFailure(
            "auth.oauth_clients_delete",
            before.responseReadError ? "INVALID_RESPONSE" : "HTTP_ERROR",
            before.transportError ? null : before.status,
            { project_ref: ref, client_id: id },
        );
    }
    const existing = projectOAuthClientSummary(before.data);
    if (!existing || existing.client_id !== id) {
        return releaseControlFailure("auth.oauth_clients_delete", "INVALID_RESPONSE", before.status, {
            project_ref: ref,
            client_id: id,
        });
    }
    if (existing.client_name === RELEASE_CANARY_CLIENT_NAME) {
        throw new Error(
            `'${RELEASE_CANARY_CLIENT_NAME}' is managed by 'supacloud oauth_clients delete'`,
        );
    }

    const mutation = await http.deleteReleaseMutation(clientPath);
    if (!mutation.ok || ![200, 204].includes(mutation.status)) {
        return releaseControlMutationFailure("auth.oauth_clients_delete", mutation, {
            project_ref: ref,
            client_id: id,
        });
    }

    const after = await http.get(clientPath, {
        maxJsonBytes: MAX_OAUTH_CLIENT_READ_BYTES,
        responseTimeoutMs: AUTH_READ_TIMEOUT_MS,
    });
    if (after.ok || after.transportError || after.status !== 404) {
        return releaseControlFailure(
            "auth.oauth_clients_delete",
            "OUTCOME_UNKNOWN",
            after.transportError ? null : after.status,
            { project_ref: ref, client_id: id },
        );
    }

    return releaseControlSuccess("auth.oauth_clients_delete", {
        project_ref: ref,
        client_id: id,
        deleted: true,
    });
}

function requiredUserId(candidate: unknown): string {
    if (typeof candidate !== "string" || !USER_ID_PATTERN.test(candidate.trim())) {
        throw new Error("'user_id' must be a UUID");
    }
    return candidate.trim().toLowerCase();
}

function boundedPage(candidate: unknown): number {
    if (candidate === undefined) return 1;
    if (typeof candidate !== "number" || !Number.isSafeInteger(candidate) || candidate < 1) {
        throw new Error("'page' must be a positive integer");
    }
    return candidate;
}

function boundedPerPage(candidate: unknown): number {
    if (candidate === undefined) return 50;
    if (typeof candidate !== "number" || !Number.isSafeInteger(candidate) || candidate < 1 || candidate > 100) {
        throw new Error("'per_page' must be an integer between 1 and 100");
    }
    return candidate;
}

function boundedText(candidate: unknown, field: string, maxLength: number): string {
    if (typeof candidate !== "string") throw new Error(`'${field}' must be a string`);
    const value = candidate.trim();
    if (!value || value.length > maxLength || /[\u0000-\u001f\u007f]/u.test(value)) {
        throw new Error(`'${field}' is invalid or exceeds ${maxLength} characters`);
    }
    return value;
}

function boundedSearch(candidate: unknown, field: "search" | "email_like"): string {
    return boundedText(candidate, field, MAX_AUTH_SEARCH_LENGTH);
}

function requiredEmail(candidate: unknown): string {
    return boundedText(candidate, "email", MAX_AUTH_EMAIL_LENGTH);
}

function safeRedirectTo(candidate: unknown): string | undefined {
    if (candidate === undefined) return undefined;
    const value = boundedText(candidate, "redirect_to", MAX_AUTH_REDIRECT_LENGTH);
    let uri: URL;
    try {
        uri = new URL(value);
    } catch {
        throw new Error("'redirect_to' must be an absolute HTTPS or loopback HTTP URL");
    }
    const loopback = uri.hostname === "localhost"
        || uri.hostname.endsWith(".localhost")
        || uri.hostname === "127.0.0.1"
        || uri.hostname === "[::1]";
    const validProtocol = uri.protocol === "https:" || (uri.protocol === "http:" && loopback && Boolean(uri.port));
    if (!validProtocol || uri.username || uri.password || uri.hash) {
        throw new Error("'redirect_to' must be an absolute HTTPS or loopback HTTP URL without credentials or fragment");
    }
    return uri.toString();
}

function isRecord(candidate: unknown): candidate is Record<string, unknown> {
    return candidate !== null && typeof candidate === "object" && !Array.isArray(candidate);
}

function safeOptionalUserField(
    candidate: Record<string, unknown>,
    field: typeof SAFE_USER_FIELDS[number],
    maxLength: number,
): string | null | undefined | typeof INVALID_FIELD {
    if (!(field in candidate)) return undefined;
    const value = candidate[field];
    if (value === null) return null;
    if (typeof value !== "string"
        || value.length > maxLength
        || /[\u0000-\u001f\u007f]/u.test(value)) return INVALID_FIELD;
    return value;
}

function projectUser(candidate: unknown): Record<string, unknown> | null {
    if (!isRecord(candidate) || typeof candidate.id !== "string" || !USER_ID_PATTERN.test(candidate.id)) return null;
    const projectedUser: Record<string, unknown> = { id: candidate.id.toLowerCase() };
    const fieldLimits = {
        email: MAX_AUTH_EMAIL_LENGTH,
        phone: MAX_AUTH_PHONE_LENGTH,
        created_at: MAX_AUTH_TIMESTAMP_LENGTH,
        last_sign_in_at: MAX_AUTH_TIMESTAMP_LENGTH,
    } as const;
    for (const field of SAFE_USER_FIELDS) {
        const value = safeOptionalUserField(candidate, field, fieldLimits[field]);
        if (value === INVALID_FIELD) return null;
        if (value !== undefined) projectedUser[field] = value;
    }
    return projectedUser;
}

function safePaginationField(candidate: unknown): number | null | undefined | typeof INVALID_FIELD {
    if (candidate === undefined) return undefined;
    if (candidate === null) return null;
    return typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate >= 0
        ? candidate
        : INVALID_FIELD;
}

function projectUserList(
    candidate: unknown,
    expectedPage: number,
    expectedPerPage: number,
): Record<string, unknown> | null {
    if (!isRecord(candidate) || !Array.isArray(candidate.users) || candidate.users.length > expectedPerPage) return null;
    const users = candidate.users.map(projectUser);
    if (users.some((user) => user === null)) return null;
    const projectedUsers = users as Record<string, unknown>[];
    const userIds = projectedUsers.map((user) => user.id as string);
    if (new Set(userIds).size !== userIds.length) return null;

    const projectedFields: Record<string, unknown> = { users: projectedUsers };
    for (const field of ["total", "page", "per_page", "next_page", "last_page"] as const) {
        const value = safePaginationField(candidate[field]);
        if (value === INVALID_FIELD) return null;
        if (value !== undefined) projectedFields[field] = value;
    }
    if (projectedFields.page !== undefined && projectedFields.page !== expectedPage) return null;
    if (projectedFields.per_page !== undefined && projectedFields.per_page !== expectedPerPage) return null;
    if (typeof projectedFields.total === "number" && projectedFields.total < projectedUsers.length) return null;
    return projectedFields;
}

function actionLink(candidate: unknown): string | null {
    const candidates: unknown[] = [candidate];
    if (isRecord(candidate)) {
        candidates.push(candidate.data, candidate.properties);
        if (isRecord(candidate.data)) candidates.push(candidate.data.properties);
    }
    for (const nested of candidates) {
        if (!isRecord(nested) || typeof nested.action_link !== "string") continue;
        const link = nested.action_link;
        if (!link || link.length > MAX_AUTH_ACTION_LINK_LENGTH || /[\u0000-\u001f\u007f]/u.test(link)) continue;
        try {
            const uri = new URL(link);
            if ((uri.protocol === "https:" || uri.protocol === "http:")
                && !uri.username
                && !uri.password
                && !uri.hash
                && uri.toString() === link) return link;
        } catch {
            // Continue looking for a valid bounded action link.
        }
    }
    return null;
}

function safeAuthReadFailure(operation: string, response: HttpResult<unknown>) {
    return {
        isError: true,
        content: [{
            type: "text" as const,
            text: JSON.stringify({
                ok: false,
                operation,
                http_status: response.transportError || response.responseReadError ? null : response.status,
                error: response.responseReadError ? "INVALID_RESPONSE" : response.transportError ? "NETWORK_ERROR" : "HTTP_ERROR",
            }, null, 2),
        }],
    };
}

async function listUsers(http: HttpTransport, args: Record<string, unknown>) {
    const ref = requiredRef(args.ref);
    const page = boundedPage(args.page);
    const perPage = boundedPerPage(args.per_page);
    const params = new URLSearchParams({ page: String(page), per_page: String(perPage) });
    for (const key of ["search", "email_like"] as const) {
        if (args[key] !== undefined) params.set(key, boundedSearch(args[key], key));
    }
    const response = await http.get(`/v1/projects/${ref}/auth/users?${params.toString()}`, {
        maxJsonBytes: MAX_AUTH_READ_BYTES,
        responseTimeoutMs: AUTH_READ_TIMEOUT_MS,
    });
    if (!response.ok) return safeAuthReadFailure("auth.list_users", response);
    const users = projectUserList(response.data, page, perPage);
    if (!users) return safeAuthReadFailure("auth.list_users", { ...response, responseReadError: true });
    return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, operation: "auth.list_users", project_ref: ref, ...users }, null, 2) }] };
}

async function getUser(http: HttpTransport, args: Record<string, unknown>) {
    const ref = requiredRef(args.ref);
    const userId = requiredUserId(args.user_id);
    const response = await http.get(`/v1/projects/${ref}/auth/users/${encodeURIComponent(userId)}`, {
        maxJsonBytes: MAX_AUTH_READ_BYTES,
        responseTimeoutMs: AUTH_READ_TIMEOUT_MS,
    });
    if (!response.ok) return safeAuthReadFailure("auth.get_user", response);
    const user = projectUser(response.data);
    if (!user || user.id !== userId) {
        return safeAuthReadFailure("auth.get_user", { ...response, responseReadError: true });
    }
    return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, operation: "auth.get_user", project_ref: ref, user }, null, 2) }] };
}

function generateLinkFailure(response: HttpResult<unknown>) {
    const outcomeUnknown = response.responseReadError
        || response.transportError
        || response.status === 408
        || response.status >= 500;
    return {
        isError: true,
        content: [{
            type: "text" as const,
            text: JSON.stringify({
                ok: false,
                operation: "auth.generate_link",
                error: {
                    code: outcomeUnknown ? "OUTCOME_UNKNOWN" : "HTTP_ERROR",
                    http_status: response.transportError ? null : response.status,
                },
            }, null, 2),
        }],
    };
}

async function generateLink(http: HttpTransport, args: Record<string, unknown>) {
    const ref = requiredRef(args.ref);
    if (typeof args.type !== "string" || !(AUTH_LINK_TYPES as readonly string[]).includes(args.type)) {
        throw new Error("'type' must be one of magiclink, recovery, or invite for 'generate_link'");
    }
    const body: Record<string, unknown> = { type: args.type, email: requiredEmail(args.email) };
    const redirectTo = safeRedirectTo(args.redirect_to);
    if (redirectTo) body.redirect_to = redirectTo;
    const response = await http.postReleaseMutation(`/v1/projects/${encodeURIComponent(ref)}/auth/users/generate-link`, body);
    if (!response.ok) return generateLinkFailure(response);
    const link = actionLink(response.data);
    if (!link) return generateLinkFailure({ ...response, responseReadError: true });
    return { content: [{ type: "text" as const, text: JSON.stringify({ ok: true, operation: "auth.generate_link", action_link: link }, null, 2) }] };
}

async function getFerrisKeyStatus(http: HttpTransport, args: Record<string, unknown>) {
    const ref = requiredRef(args.ref);
    const response = await http.get(`/v1/projects/${encodeURIComponent(ref)}/auth/ferriskey/status`, {
        maxJsonBytes: MAX_OAUTH_CLIENT_READ_BYTES,
        responseTimeoutMs: AUTH_READ_TIMEOUT_MS,
    });
    if (!response.ok) return safeAuthReadFailure("auth.ferriskey_status", response);
    if (!isRecord(response.data)
        || response.data.engine !== "ferriskey"
        || response.data.project_ref !== ref
        || typeof response.data.realm !== "string"
        || typeof response.data.issuer !== "string") {
        return safeAuthReadFailure("auth.ferriskey_status", { ...response, responseReadError: true });
    }
    const channels = Array.isArray(response.data.domestic_channels)
        ? response.data.domestic_channels
            .filter(isRecord)
            .map((ch) => ({
                alias: typeof ch.alias === "string" ? ch.alias : "unknown",
                protocol: typeof ch.protocol === "string" ? ch.protocol : "unknown",
                configured: ch.configured === true,
                enabled: ch.enabled === true,
                endpoint: typeof ch.endpoint === "string" ? ch.endpoint : null,
            }))
        : [];
    return {
        content: [{
            type: "text" as const,
            text: JSON.stringify({
                ok: true,
                operation: "auth.ferriskey_status",
                engine: "ferriskey",
                project_ref: ref,
                realm: response.data.realm,
                ferriskey_configured: response.data.ferriskey_configured === true,
                issuer: response.data.issuer,
                oidc_discovery_url: typeof response.data.oidc_discovery_url === "string" ? response.data.oidc_discovery_url : null,
                jwks_url: typeof response.data.jwks_url === "string" ? response.data.jwks_url : null,
                webhook_endpoint: typeof response.data.webhook_endpoint === "string" ? response.data.webhook_endpoint : null,
                projected_users_count: typeof response.data.projected_users_count === "number" ? response.data.projected_users_count : 0,
                domestic_channels: channels,
            }, null, 2),
        }],
    };
}

async function provisionFerrisKeyRealm(http: HttpTransport, args: Record<string, unknown>): Promise<ReleaseControlToolResponse> {
    const ref = requiredRef(args.ref);
    const applyLive = args.apply_live === true;
    const rawRedirects = args.allowed_redirect_uris ?? args.redirect_uris;
    let allowedRedirectUris: string[] | undefined;
    if (rawRedirects !== undefined) {
        allowedRedirectUris = parseRedirectUrisArg({ redirect_uris: rawRedirects }, true);
    }
    const body: Record<string, unknown> = {
        apply_live: applyLive,
        ...(allowedRedirectUris ? { allowed_redirect_uris: allowedRedirectUris } : {}),
    };
    const mutation = await http.postReleaseMutation(`/v1/projects/${encodeURIComponent(ref)}/auth/ferriskey/provision`, body);
    if (!mutation.ok) {
        return releaseControlMutationFailure("auth.ferriskey_provision", mutation, { project_ref: ref });
    }
    if (!isRecord(mutation.data) || mutation.data.engine !== "ferriskey" || mutation.data.project_ref !== ref) {
        return releaseControlFailure("auth.ferriskey_provision", "OUTCOME_UNKNOWN", mutation.status, { project_ref: ref });
    }
    const bp = isRecord(mutation.data.blueprint) ? mutation.data.blueprint : null;
    const pubClient = bp && isRecord(bp.public_web_client) ? bp.public_web_client : null;
    return releaseControlSuccess("auth.ferriskey_provision", {
        engine: "ferriskey",
        project_ref: ref,
        realm: bp && typeof bp.realm === "string" ? bp.realm : ref,
        apply_live: applyLive,
        public_client_id: pubClient && typeof pubClient.client_id === "string" ? pubClient.client_id : `${ref}-web`,
        live_applied: applyLive && isRecord(mutation.data.live_receipt),
    });
}

async function migrateProjectToFerrisKey(http: HttpTransport, args: Record<string, unknown>): Promise<ReleaseControlToolResponse> {
    const ref = requiredRef(args.ref);
    const dryRun = args.dry_run !== false;
    const executeOnline = !dryRun && args.execute_online === true;
    const body: Record<string, unknown> = {
        dry_run: dryRun,
        execute_online: executeOnline,
        include_unconfirmed: args.include_unconfirmed !== false,
        include_anonymous: args.include_anonymous === true,
        include_deleted: args.include_deleted === true,
    };
    const mutation = await http.postReleaseMutation(`/v1/projects/${encodeURIComponent(ref)}/auth/migrate-ferriskey`, body);
    if (!mutation.ok) {
        return releaseControlMutationFailure("auth.migrate_ferriskey", mutation, { project_ref: ref });
    }
    if (!isRecord(mutation.data) || mutation.data.engine !== "ferriskey" || mutation.data.project_ref !== ref) {
        return releaseControlFailure("auth.migrate_ferriskey", "OUTCOME_UNKNOWN", mutation.status, { project_ref: ref });
    }
    const rawSummary = isRecord(mutation.data.summary) ? mutation.data.summary : {};
    const safeSummary: Record<string, number> = {};
    for (const k of [
        "total_source_users",
        "migrated_users",
        "skipped_deleted",
        "skipped_anonymous",
        "bcrypt_preserved_count",
        "passwordless_count",
        "unsupported_hash_count",
        "sanitized_colon_roles",
    ] as const) {
        if (typeof rawSummary[k] === "number" && Number.isFinite(rawSummary[k])) {
            safeSummary[k] = rawSummary[k] as number;
        }
    }
    return releaseControlSuccess("auth.migrate_ferriskey", {
        engine: "ferriskey",
        project_ref: ref,
        target_realm: typeof mutation.data.target_realm === "string" ? mutation.data.target_realm : ref,
        dry_run: mutation.data.dry_run === true,
        bcrypt_csv_rows: typeof mutation.data.bcrypt_csv_rows === "number" ? mutation.data.bcrypt_csv_rows : 0,
        online_imported: typeof mutation.data.online_imported === "number" ? mutation.data.online_imported : 0,
        summary: safeSummary,
    });
}

function formatProviders(data: unknown): string {
    if (!data || typeof data !== "object") return JSON.stringify(data, null, 2);
    const result = data as { providers?: Record<string, { enabled: boolean; client_id?: string }> };
    const providers = result.providers || {};
    const entries = Object.entries(providers);
    if (entries.length === 0) return "No providers configured.";
    const enabled = entries.filter(([, v]) => v.enabled);
    const disabled = entries.filter(([, v]) => !v.enabled);
    let out = `🔐 OAuth Providers (${enabled.length} enabled / ${disabled.length} disabled):\n\n`;
    if (enabled.length) { out += "✅ Enabled:\n"; for (const [n, c] of enabled) out += `  - ${n}: client_id=${c.client_id || "N/A"}\n`; out += "\n"; }
    if (disabled.length) { out += "⏹️ Disabled:\n"; for (const [n] of disabled) out += `  - ${n}\n`; }
    return out;
}

export function registerAuthTools(
    server: ToolServer,
    http: HttpTransport,
    options: { projectRef?: string } = {},
): void {
    const defaultRef = options.projectRef;
    registerTool(server,
        "auth",
        `Auth & OAuth provider management, business OAuth 2.1 / OIDC client lifecycle (supacloud auth oauth-clients <list|get|create|update|delete>), controlled user lookup, and login-link generation.
Actions: list_users, get_user, generate_link, list_providers, get_provider, configure_provider, update_provider, disable_provider, supported_providers, wechat_status, wechat_mini, wechat_mp, wechat_open, import_supabase, get_settings, update_settings, get_config, update_config, get_oauth_server, migrate_oauth_server, ferriskey_status, ferriskey_provision, migrate_ferriskey, oauth_clients_list, oauth_clients_get, oauth_clients_create, oauth_clients_update, oauth_clients_delete`,
        {
            action: withDescription(stringEnum([
                "list_users", "get_user", "generate_link",
                "list_providers", "get_provider", "configure_provider", "update_provider",
                "disable_provider", "supported_providers",
                "wechat_status", "wechat_mini", "wechat_mp", "wechat_open",
                "import_supabase",
                "get_settings", "update_settings",
                "get_config", "update_config",
                "get_oauth_server", "migrate_oauth_server",
                "ferriskey_status", "ferriskey_provision", "migrate_ferriskey",
                "oauth_clients_list", "oauth_clients_get",
                "oauth_clients_create", "oauth_clients_update", "oauth_clients_delete",
            ]), "Action to perform"),
            ref: optional(Type.String(), defaultRef ? "Project ref (defaults to linked project)" : "Project ref (required for most actions)"),
            user_id: optional(Type.String(), "[get_user] Exact auth user UUID"),
            page: optional(Type.Integer({ minimum: 1 }), "[list_users] 1-based page"),
            per_page: optional(Type.Integer({ minimum: 1, maximum: 100 }), "[list_users] Users per page (1-100)"),
            search: optional(Type.String(), "[list_users] Search user email, phone, or UUID"),
            email_like: optional(Type.String(), "[list_users] Search user email or phone"),
            type: optional(stringEnum(AUTH_LINK_TYPES), "[generate_link] magiclink, recovery, or invite"),
            email: optional(Type.String(), "[generate_link] User email"),
            redirect_to: optional(Type.String(), "[generate_link] Absolute HTTPS or loopback callback"),
            provider: optional(Type.String(), "[*_provider] Provider name (github, google, wechat, etc.)"),
            client_id: optional(Type.String(), "[configure/update/oauth_clients_get/oauth_clients_update/oauth_clients_delete] OAuth Client ID"),
            client_secret: optional(Type.String(), "[configure_provider/update_provider] External OAuth Provider Client Secret"),
            redirect_uri: optional(Type.String(), "[configure/update/wechat_open/oauth_clients_create/oauth_clients_update] Redirect URI"),
            redirect_uris: optional(oauthStringListSchema, "[oauth_clients_create/oauth_clients_update] Comma-separated or JSON array of HTTPS / port-bound loopback callback URIs"),
            client_name: optional(Type.String(), "[oauth_clients_create/oauth_clients_update] Business OAuth client display name"),
            client_type: optional(stringEnum(OAUTH_CLIENT_TYPES), "[oauth_clients_create] OAuth client type: public (default) or confidential"),
            token_endpoint_auth_method: optional(
                stringEnum(OAUTH_TOKEN_AUTH_METHODS),
                "[oauth_clients_create/oauth_clients_update] none, client_secret_basic, or client_secret_post",
            ),
            grant_types: optional(oauthStringListSchema, "[oauth_clients_create/oauth_clients_update] Comma-separated or JSON array of grant types (authorization_code, refresh_token)"),
            client_uri: optional(Type.String(), "[oauth_clients_create/oauth_clients_update] Client homepage URI"),
            logo_uri: optional(Type.String(), "[oauth_clients_create/oauth_clients_update] Client logo URI"),
            url: optional(Type.String(), "[configure] Custom OAuth URL"),
            app_id: optional(Type.String(), "[wechat_*] WeChat App ID"),
            app_secret: optional(Type.String(), "[wechat_*] WeChat App Secret"),
            pseudo_email_domain: optional(Type.String(), "[wechat_mini] Pseudo-email domain for newly created WeChat users (default: wechat.supacloud.local)"),
            jwt_secret: optional(Type.String(), "[import_supabase] Original external Supabase GOTRUE_JWT_SECRET"),
            anon_key: optional(Type.String(), "[import_supabase] Original external Supabase SUPABASE_ANON_KEY"),
            service_role_key: optional(Type.String(), "[import_supabase] Original external Supabase SUPABASE_SERVICE_ROLE_KEY"),
            legacy_jwt_ref: optional(Type.String(), "[import_supabase] Optional external Supabase project ref claim alias"),
            config: optional(authConfigSchema, "[update_settings/update_config] Config fields as a JSON object"),
            allow_dynamic_registration: optional(Type.Boolean(), "[migrate_oauth_server] Enable dynamic client registration"),
            authorization_path: optional(Type.String(), "[migrate_oauth_server] Hosted OAuth authorization path"),
            allowed_redirect_uris: optional(oauthStringListSchema, "[ferriskey_provision] Allowed OIDC PKCE callback URIs for the realm public client"),
            apply_live: optional(Type.Boolean(), "[ferriskey_provision] Apply multi-realm blueprint live to FerrisKey"),
            dry_run: optional(Type.Boolean(), "[migrate_ferriskey] Preview zero-password-reset GoTrue->FerrisKey migration without mutating (default: true)"),
            execute_online: optional(Type.Boolean(), "[migrate_ferriskey] Push preserved-UUID users online when dry_run=false"),
            include_unconfirmed: optional(Type.Boolean(), "[migrate_ferriskey] Include unconfirmed users (default: true)"),
            include_anonymous: optional(Type.Boolean(), "[migrate_ferriskey] Include anonymous users (default: false)"),
            include_deleted: optional(Type.Boolean(), "[migrate_ferriskey] Include soft-deleted users (default: false)"),
        },
        async (rawArgs) => {
            const resolvedRef = typeof rawArgs.ref === "string" && rawArgs.ref.trim() ? rawArgs.ref : defaultRef;
            const args = rawArgs.action === "supported_providers" || rawArgs.ref !== undefined || !resolvedRef
                ? rawArgs
                : { ...rawArgs, ref: resolvedRef };
            const { action, ref, provider, client_id, client_secret, redirect_uri, url, app_id, app_secret, pseudo_email_domain, jwt_secret, anon_key, service_role_key, legacy_jwt_ref, config } = args;
            const need = (f: string) => { if (!ref) throw new Error(`'${f}' required for '${action}'`); };
            const ok = (res: HttpResult<unknown>) => res.ok ? JSON.stringify(res.data, null, 2) : `❌ Failed (${res.status}): ${JSON.stringify(res.data)}`;

            let text: string;
            switch (action) {
                case "list_users":
                    return listUsers(http, args);
                case "get_user":
                    return getUser(http, args);
                case "generate_link":
                    return generateLink(http, args);
                case "get_oauth_server":
                    return getOAuthServer(http, requiredRef(ref));
                case "migrate_oauth_server":
                    return migrateOAuthServer(http, args);
                case "ferriskey_status":
                    return getFerrisKeyStatus(http, args);
                case "ferriskey_provision":
                    return provisionFerrisKeyRealm(http, args);
                case "migrate_ferriskey":
                    return migrateProjectToFerrisKey(http, args);
                case "oauth_clients_list":
                    return listBusinessOAuthClients(http, args);
                case "oauth_clients_get":
                    return getBusinessOAuthClient(http, args);
                case "oauth_clients_create":
                    return createBusinessOAuthClient(http, args);
                case "oauth_clients_update":
                    return updateBusinessOAuthClient(http, args);
                case "oauth_clients_delete":
                    return deleteBusinessOAuthClient(http, args);
                case "list_providers": {
                    need("ref");
                    const lp = await http.get(`/v1/projects/${ref}/auth/providers`);
                    text = lp.ok ? formatProviders(lp.data) : `❌ Failed (${lp.status})`;
                    break;
                }
                case "get_provider":
                    need("ref"); if (!provider) throw new Error("'provider' required");
                    text = ok(await http.get(`/v1/projects/${ref}/auth/providers/${provider}`));
                    break;
                case "configure_provider": {
                    need("ref"); if (!provider || !client_id || !client_secret) throw new Error("provider, client_id, client_secret required");
                    const body: Record<string, string> = { client_id, client_secret };
                    if (redirect_uri) body.redirect_uri = redirect_uri;
                    if (url) body.url = url;
                    const r = await http.post(`/v1/projects/${ref}/auth/providers/${provider}`, body);
                    text = r.ok ? `✅ Provider ${provider} configured\n${JSON.stringify(r.data, null, 2)}` : `❌ Failed (${r.status}): ${JSON.stringify(r.data)}`;
                    break;
                }
                case "update_provider": {
                    need("ref"); if (!provider) throw new Error("'provider' required");
                    const body: Record<string, string> = {};
                    if (client_id) body.client_id = client_id;
                    if (client_secret) body.client_secret = client_secret;
                    if (redirect_uri) body.redirect_uri = redirect_uri;
                    const r = await http.patch(`/v1/projects/${ref}/auth/providers/${provider}`, body);
                    text = r.ok ? `✅ Provider ${provider} updated` : `❌ Failed (${r.status})`;
                    break;
                }
                case "disable_provider":
                    need("ref"); if (!provider) throw new Error("'provider' required");
                    text = (await http.delete(`/v1/projects/${ref}/auth/providers/${provider}`)).ok ? `✅ Provider ${provider} disabled` : "❌ Failed";
                    break;
                case "supported_providers":
                    text = ok(await http.get("/v1/projects/_/auth/supported-providers"));
                    break;
                case "wechat_status":
                    need("ref");
                    text = ok(await http.get(`/v1/projects/${encodeURIComponent(ref!)}/auth/wechat`));
                    break;
                case "wechat_mini": {
                    need("ref"); if (!app_id || !app_secret) throw new Error("app_id and app_secret required");
                    const b: Record<string, string> = { app_id, app_secret };
                    if (pseudo_email_domain) b.pseudo_email_domain = pseudo_email_domain;
                    text = ok(await http.post(`/v1/projects/${encodeURIComponent(ref!)}/auth/wechat/miniprogram`, b));
                    break;
                }
                case "wechat_mp": {
                    need("ref"); if (!app_id || !app_secret) throw new Error("app_id and app_secret required");
                    const b: Record<string, string> = { app_id, app_secret };
                    if (redirect_uri) b.redirect_uri = redirect_uri;
                    text = ok(await http.post(`/v1/projects/${encodeURIComponent(ref!)}/auth/wechat/mp`, b));
                    break;
                }
                case "wechat_open": {
                    need("ref"); if (!app_id || !app_secret) throw new Error("app_id and app_secret required");
                    const b: Record<string, string> = { app_id, app_secret };
                    if (redirect_uri) b.redirect_uri = redirect_uri;
                    text = ok(await http.post(`/v1/projects/${encodeURIComponent(ref!)}/auth/wechat/open`, b));
                    break;
                }
                case "import_supabase": {
                    need("ref"); if (!jwt_secret) throw new Error("'jwt_secret' required for 'import_supabase'");
                    const b: Record<string, string> = { jwt_secret };
                    if (anon_key) b.anon_key = anon_key;
                    if (service_role_key) b.service_role_key = service_role_key;
                    if (legacy_jwt_ref) b.legacy_jwt_ref = legacy_jwt_ref;
                    return authMutationResult(
                        await http.post(`/v1/projects/${encodeURIComponent(ref!)}/auth/import-supabase`, b),
                        "✅ Imported external Supabase Auth material",
                    );
                }
                case "get_settings":
                    need("ref"); text = ok(await http.get(`/v1/projects/${ref}/auth/config`));
                    break;
                case "update_settings":
                    need("ref"); if (!config) throw new Error("'config' required");
                    return authMutationResult(
                        await http.patch(`/v1/projects/${ref}/auth/config`, config),
                        "✅ Auth settings updated",
                    );
                case "get_config":
                    need("ref"); text = ok(await http.get(`/v1/projects/${ref}/auth/config`));
                    break;
                case "update_config":
                    need("ref"); if (!config) throw new Error("'config' required");
                    return authMutationResult(
                        await http.patch(`/v1/projects/${ref}/auth/config`, config),
                        "✅ Auth config updated",
                    );
                default: text = `❌ Unknown action: ${action}`;
            }
            return { content: [{ type: "text" as const, text }] };
        }
    );
}
