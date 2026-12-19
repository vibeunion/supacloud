import { createHash } from "node:crypto";
import {
  DATA_PLANE_SNAPSHOT_SCHEMA,
  parseRustCutoverReceipt,
  type DataPlaneSnapshot,
  type OpaqueKeyDigestEntry,
  type RustCutoverReceipt,
  type SubmitProjectReleaseInput,
  type TenantDataPlaneProjection,
  type TenantServingStatus,
} from "@supacloud/delivery/release-saga-contract";

function resolvePostrustPort(cfg: Record<string, unknown>): number {
  for (const key of ["postrust_port", "pgrst_port", "postgrest_port", "rest_port"]) {
    const val = cfg[key];
    if (typeof val === "number" && Number.isInteger(val) && val > 0 && val <= 65535) return val;
    if (typeof val === "string" && /^[0-9]+$/.test(val.trim())) {
      const parsed = Number(val.trim());
      if (parsed > 0 && parsed <= 65535) return parsed;
    }
  }
  return 3000;
}

export interface RustOpsPrincipal {
  type: "master" | "admin" | "project";
  id: string;
}

export interface RegisterDevSessionPayload {
  environment_id: string;
  function_slug?: string | null;
  upstream_origin: string;
  ttl_seconds?: number;
}

export interface RustBridgeHttpResponse {
  status: number;
  ok: boolean;
  body: Record<string, unknown>;
}

export interface SyncTenantsToDataPlaneInput {
  generation: number;
  globalMaintenanceQuiesced?: boolean;
  tenants: Record<string, TenantDataPlaneProjection>;
}

export interface SyncTenantsToDataPlaneResult {
  ok: boolean;
  status: number;
  body: Record<string, unknown>;
  snapshot: DataPlaneSnapshot;
  publish: RustBridgeHttpResponse;
  reload: RustBridgeHttpResponse | null;
}

export interface DataPlaneProjectSnapshotRow {
  ref: string;
  status?: string | null;
  config?: unknown;
  publishable_key?: string | null;
  secret_key_hash?: string | null;
  anon_key_hash?: string | null;
  service_role_key_hash?: string | null;
}

export interface DataPlaneReconcileOptions {
  loadProjects?: () => Promise<DataPlaneProjectSnapshotRow[]>;
}

export interface DataPlaneReconcileReport {
  ok: boolean;
  reachable: boolean;
  generation: number;
  tenantCount: number;
  status: number;
}

export interface RustOpsdServiceOptions {
  opsdBaseUrl?: string;
  opsdControlToken?: string | undefined;
  dataGatewayBaseUrl?: string;
  dataGatewayInternalToken?: string | undefined;
  timeoutMs?: number;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
}

const LOOPBACK_HOST = "127.0.0.1";
const DEFAULT_OPSD_PORT = 9110;
const DEFAULT_DATA_GATEWAY_PORT = 9112;

function loopbackOrigin(port: number): string {
  return ["http", `://${LOOPBACK_HOST}:${port}`].join("");
}

export function isCutoverQuiesced(env: NodeJS.ProcessEnv = process.env): boolean {
  const flag = env["SUPACLOUD_CUTOVER_QUIESCED"]?.trim().toLowerCase();
  return flag === "1" || flag === "true";
}

function normalizeBaseUrl(raw: string, fallback: string): string {
  const trimmed = raw.trim();
  return (trimmed.length > 0 ? trimmed : fallback).replace(/\/+$/, "");
}

async function parseJsonSafe(response: Response): Promise<Record<string, unknown>> {
  const text = await response.text();
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { value: parsed };
  } catch {
    return { error_code: "INVALID_UPSTREAM_JSON", message: "Upstream daemon returned malformed JSON" };
  }
}

export class RustOpsdService {
  private readonly opsdBaseUrl: string;
  private readonly opsdControlToken: string | undefined;
  private readonly dataGatewayBaseUrl: string;
  private readonly dataGatewayInternalToken: string | undefined;
  private readonly timeoutMs: number;
  private readonly fetchImpl: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

  constructor(options: RustOpsdServiceOptions = {}) {
    this.opsdBaseUrl = normalizeBaseUrl(
      options.opsdBaseUrl ?? process.env["SUPACLOUD_OPSD_URL"] ?? "",
      loopbackOrigin(DEFAULT_OPSD_PORT),
    );
    this.opsdControlToken =
      options.opsdControlToken ?? process.env["OPSD_CONTROL_TOKEN"]?.trim() ?? undefined;
    this.dataGatewayBaseUrl = normalizeBaseUrl(
      options.dataGatewayBaseUrl ?? process.env["SUPACLOUD_DATA_GATEWAY_URL"] ?? "",
      loopbackOrigin(DEFAULT_DATA_GATEWAY_PORT),
    );
    this.dataGatewayInternalToken =
      options.dataGatewayInternalToken
      ?? process.env["DATA_GATEWAY_INTERNAL_TOKEN"]?.trim()
      ?? undefined;
    this.timeoutMs = options.timeoutMs ?? 60_000;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
  }

  private opsdHeaders(principal?: RustOpsPrincipal): Record<string, string> {
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (this.opsdControlToken) {
      headers["authorization"] = `Bearer ${this.opsdControlToken}`;
    }
    if (principal) {
      headers["x-supacloud-principal-type"] = principal.type;
      headers["x-supacloud-principal-id"] = principal.id;
    }
    return headers;
  }

  private dataGatewayHeaders(contentTypeJson: boolean): Record<string, string> {
    const headers: Record<string, string> = {};
    if (contentTypeJson) {
      headers["content-type"] = "application/json";
    }
    if (this.dataGatewayInternalToken) {
      headers["authorization"] = `Bearer ${this.dataGatewayInternalToken}`;
    }
    return headers;
  }

  private async requestJson(
    url: string,
    init: RequestInit,
  ): Promise<RustBridgeHttpResponse> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const response = await this.fetchImpl(url, {
        ...init,
        signal: controller.signal,
      });
      const body = await parseJsonSafe(response);
      return {
        status: response.status,
        ok: response.ok,
        body,
      };
    } catch (error: unknown) {
      return {
        status: 503,
        ok: false,
        body: {
          ok: false,
          error_code: "RUST_DAEMON_UNREACHABLE",
          message: error instanceof Error ? error.message : String(error),
        },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async submitProjectRelease(
    projectRef: string,
    input: SubmitProjectReleaseInput,
    principal: RustOpsPrincipal,
  ): Promise<RustBridgeHttpResponse> {
    const url = `${this.opsdBaseUrl}/v1/projects/${encodeURIComponent(projectRef)}/releases`;
    return this.requestJson(url, {
      method: "POST",
      headers: this.opsdHeaders(principal),
      body: JSON.stringify(input),
    });
  }

  async getProjectReleaseStatus(
    projectRef: string,
    mutationId: string,
  ): Promise<RustBridgeHttpResponse> {
    const url = `${this.opsdBaseUrl}/v1/projects/${encodeURIComponent(projectRef)}/releases/${encodeURIComponent(mutationId)}`;
    return this.requestJson(url, {
      method: "GET",
      headers: this.opsdHeaders(),
    });
  }

  async gcProjectFunctionGenerations(projectRef: string): Promise<RustBridgeHttpResponse> {
    const url = `${this.opsdBaseUrl}/v1/projects/${encodeURIComponent(projectRef)}/gc`;
    return this.requestJson(url, {
      method: "POST",
      headers: this.opsdHeaders(),
    });
  }

  async streamProjectTail(
    projectRef: string,
    query: { slug?: string | undefined; minStatus?: number | undefined } = {},
  ): Promise<Response> {
    const params = new URLSearchParams();
    if (query.slug) params.set("slug", query.slug);
    if (query.minStatus !== undefined) params.set("min_status", String(query.minStatus));
    const qs = params.toString();
    const url = `${this.dataGatewayBaseUrl}/v1/projects/${encodeURIComponent(projectRef)}/tail${qs ? `?${qs}` : ""}`;
    try {
      const upstream = await this.fetchImpl(url, {
        method: "GET",
        headers: this.dataGatewayHeaders(false),
      });
      return new Response(upstream.body, {
        status: upstream.status,
        headers: {
          "content-type":
            upstream.headers.get("content-type") ?? "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        },
      });
    } catch (error: unknown) {
      return new Response(
        JSON.stringify({
          error_code: "RUST_DATA_GATEWAY_UNREACHABLE",
          message: error instanceof Error ? error.message : String(error),
        }),
        {
          status: 503,
          headers: { "content-type": "application/json" },
        },
      );
    }
  }

  async createDevSession(
    projectRef: string,
    payload: RegisterDevSessionPayload,
  ): Promise<RustBridgeHttpResponse> {
    const url = `${this.dataGatewayBaseUrl}/v1/projects/${encodeURIComponent(projectRef)}/dev-sessions`;
    return this.requestJson(url, {
      method: "POST",
      headers: this.dataGatewayHeaders(true),
      body: JSON.stringify(payload),
    });
  }

  async heartbeatDevSession(
    projectRef: string,
    sessionId: string,
  ): Promise<RustBridgeHttpResponse> {
    const url = `${this.dataGatewayBaseUrl}/v1/projects/${encodeURIComponent(projectRef)}/dev-sessions/${encodeURIComponent(sessionId)}/heartbeat`;
    return this.requestJson(url, {
      method: "POST",
      headers: this.dataGatewayHeaders(true),
    });
  }

  async revokeDevSession(
    projectRef: string,
    sessionId: string,
  ): Promise<RustBridgeHttpResponse> {
    const url = `${this.dataGatewayBaseUrl}/v1/projects/${encodeURIComponent(projectRef)}/dev-sessions/${encodeURIComponent(sessionId)}`;
    return this.requestJson(url, {
      method: "DELETE",
      headers: this.dataGatewayHeaders(false),
    });
  }

  async publishDataPlaneSnapshot(snapshot: DataPlaneSnapshot): Promise<RustBridgeHttpResponse> {
    const url = `${this.opsdBaseUrl}/v1/ops/snapshot/publish`;
    return this.requestJson(url, {
      method: "POST",
      headers: this.opsdHeaders(),
      body: JSON.stringify(snapshot),
    });
  }

  async reloadDataGatewaySnapshot(): Promise<RustBridgeHttpResponse> {
    const url = `${this.dataGatewayBaseUrl}/internal/snapshot/reload`;
    return this.requestJson(url, {
      method: "POST",
      headers: this.dataGatewayHeaders(false),
    });
  }

  private lastGeneration = 0;
  private reconcileInFlight: Promise<DataPlaneReconcileReport> | null = null;

  async reloadPostrustSchema(
    projectRef: string,
    expectedSurface?: Record<string, unknown>,
  ): Promise<RustBridgeHttpResponse> {
    const url = `${this.opsdBaseUrl}/v1/projects/${encodeURIComponent(projectRef)}/postrust/reload`;
    return this.requestJson(url, {
      method: "POST",
      headers: this.opsdHeaders(),
      body: expectedSurface ? JSON.stringify(expectedSurface) : "",
    });
  }

  schedulePostrustReload(projectRef: string): void {
    const isTestEnv =
      process.env.NODE_ENV === "test"
      || process.env["BUN_ENV"] === "test";
    if (isTestEnv && process.env["SUPACLOUD_FORCE_OPSD_HOOKS"] !== "1") {
      return;
    }
    void this.reloadPostrustSchema(projectRef).catch(() => undefined);
  }

  scheduleBackgroundReconcile(): void {
    const isTestEnv =
      process.env.NODE_ENV === "test"
      || process.env["BUN_ENV"] === "test";
    if (isTestEnv && process.env["SUPACLOUD_FORCE_OPSD_HOOKS"] !== "1") {
      return;
    }
    void this.reconcileTenantsFromDatabase().catch(() => undefined);
  }

  async syncTenantsToDataPlane(
    input: SyncTenantsToDataPlaneInput,
  ): Promise<SyncTenantsToDataPlaneResult> {
    const snapshot: DataPlaneSnapshot = {
      schema: DATA_PLANE_SNAPSHOT_SCHEMA,
      generation: input.generation,
      issuedAt: new Date().toISOString(),
      globalMaintenanceQuiesced: input.globalMaintenanceQuiesced === true,
      tenants: input.tenants,
      signatureHmacSha256: "0".repeat(64),
    };
    const publish = await this.publishDataPlaneSnapshot(snapshot);
    if (!publish.ok) {
      return {
        ok: false,
        status: publish.status,
        body: publish.body,
        snapshot,
        publish,
        reload: null,
      };
    }
    const reload = await this.reloadDataGatewaySnapshot();
    return {
      ok: reload.ok,
      status: reload.status,
      body: reload.body,
      snapshot,
      publish,
      reload,
    };
  }

  async reconcileTenantsFromDatabase(
    options: DataPlaneReconcileOptions = {},
  ): Promise<DataPlaneReconcileReport> {
    if (!options.loadProjects && this.reconcileInFlight) {
      return this.reconcileInFlight;
    }
    const task = (async (): Promise<DataPlaneReconcileReport> => {
      const rows: DataPlaneProjectSnapshotRow[] = options.loadProjects
        ? await options.loadProjects()
        : await (async () => {
            const { sql } = await import("../db");
            return await sql<DataPlaneProjectSnapshotRow[]>`
              SELECT ref, status, config, publishable_key, secret_key_hash,
                     anon_key_hash, service_role_key_hash
              FROM projects
              WHERE deleted_at IS NULL
              ORDER BY ref
            `;
          })();

      const tenants: Record<string, TenantDataPlaneProjection> = {};
      for (const row of rows) {
        if (!row.ref || typeof row.ref !== "string") continue;
        const normalizedStatus = (row.status ?? "active").toLowerCase();
        const servingStatus: TenantServingStatus =
          normalizedStatus === "paused" || normalizedStatus === "inactive"
            ? "paused"
            : "active";
        const cfgRecord =
          row.config && typeof row.config === "object" && !Array.isArray(row.config)
            ? (row.config as Record<string, unknown>)
            : {};
        const postrustPort = resolvePostrustPort(cfgRecord);
        const opaqueKeys: OpaqueKeyDigestEntry[] = [];
        if (typeof row.publishable_key === "string" && row.publishable_key.length > 0) {
          opaqueKeys.push({
            keyId: "publishable",
            digestSha256: createHash("sha256").update(row.publishable_key, "utf8").digest("hex"),
            role: "anon",
          });
        }
        if (typeof row.secret_key_hash === "string" && /^[0-9a-f]{64}$/i.test(row.secret_key_hash)) {
          opaqueKeys.push({
            keyId: "secret",
            digestSha256: row.secret_key_hash.toLowerCase(),
            role: "service_role",
          });
        }
        if (typeof row.anon_key_hash === "string" && /^[0-9a-f]{64}$/i.test(row.anon_key_hash)) {
          opaqueKeys.push({
            keyId: "anon",
            digestSha256: row.anon_key_hash.toLowerCase(),
            role: "anon",
          });
        }
        if (
          typeof row.service_role_key_hash === "string"
          && /^[0-9a-f]{64}$/i.test(row.service_role_key_hash)
        ) {
          opaqueKeys.push({
            keyId: "service_role",
            digestSha256: row.service_role_key_hash.toLowerCase(),
            role: "service_role",
          });
        }
        const rawBg = cfgRecord["background_routes"];
        const backgroundRoutes: Record<string, string[]> = {};
        if (rawBg && typeof rawBg === "object" && !Array.isArray(rawBg)) {
          for (const [slug, patterns] of Object.entries(rawBg as Record<string, unknown>)) {
            if (Array.isArray(patterns)) {
              backgroundRoutes[slug] = patterns.filter(
                (item): item is string => typeof item === "string" && item.length > 0,
              );
            }
          }
        }
        tenants[row.ref] = {
          projectRef: row.ref,
          status: servingStatus,
          postrustPort,
          rateLimitRps: 200,
          storageMaxObjectBytes: 1024 * 1024 * 1024,
          opaqueKeys,
          jwksPublicKeys: [],
          backgroundRoutes,
          activeFunctionReleaseId: null,
          activeFrontendReleaseId: null,
        };
      }

      const nextGen = Math.max(Date.now(), this.lastGeneration + 1);
      this.lastGeneration = nextGen;
      const outcome = await this.syncTenantsToDataPlane({
        generation: nextGen,
        globalMaintenanceQuiesced: isCutoverQuiesced(),
        tenants,
      });
      return {
        ok: outcome.ok,
        reachable: outcome.status !== 503,
        generation: nextGen,
        tenantCount: Object.keys(tenants).length,
        status: outcome.status,
      };
    })();

    if (!options.loadProjects) {
      this.reconcileInFlight = task.finally(() => {
        if (this.reconcileInFlight === task) this.reconcileInFlight = null;
      });
      return this.reconcileInFlight;
    }
    return task;
  }

  async cutoverPreflight(): Promise<RustBridgeHttpResponse> {
    return this.requestJson(`${this.opsdBaseUrl}/v1/ops/cutover/preflight`, {
      method: "GET",
      headers: this.opsdHeaders(),
    });
  }

  async executePlannedDowntimeCutover(): Promise<
    { ok: true; receipt: RustCutoverReceipt } | { ok: false; status: number; body: Record<string, unknown> }
  > {
    const response = await this.requestJson(`${this.opsdBaseUrl}/v1/ops/cutover/execute`, {
      method: "POST",
      headers: this.opsdHeaders(),
    });
    if (!response.ok || response.status !== 200) {
      return { ok: false, status: response.status, body: response.body };
    }
    const receipt = parseRustCutoverReceipt(response.body);
    return { ok: true, receipt };
  }
}

export const rustOpsdService = new RustOpsdService();
